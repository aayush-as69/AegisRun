// SDK (local transport) and CLI on directories imported from disk, through the real engine.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { AegisRun } from "../../src/sdk/index.js";
import { detectBackend } from "../../src/lib/harness/sandbox.js";
import { pool } from "./helpers.mjs";

process.env.AEGIS_QUIET = "1";
const sb = detectBackend(true);
const SKIP = sb.ready ? false : `no sandbox available: ${sb.reasons.join("; ")}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aegsdk-"));
function repo(name, impl) {
  const d = path.join(tmp, name);
  fs.mkdirSync(path.join(d, "tests"), { recursive: true });
  fs.writeFileSync(path.join(d, "calc.py"), `def add(a, b):\n    return ${impl}\n`);
  fs.writeFileSync(path.join(d, "tests", "test_calc.py"), "from calc import add\n\ndef test_add():\n    assert add(2, 2) == 4\n");
  fs.writeFileSync(path.join(d, ".env"), "API_KEY=do-not-copy\n");
  fs.mkdirSync(path.join(d, "node_modules", "x"), { recursive: true });
  fs.writeFileSync(path.join(d, "node_modules", "x", "i.js"), "");
  return d;
}
const ok = repo("ok", "a + b");
const broken = repo("broken", "a - b");

test.before(async () => {
  await pool.query("delete from jobs where status in ('queued','leased')");
});

test("SDK: a healthy repository completes through the acceptance gate; the original is untouched", { skip: SKIP }, async () => {
  const h = new AegisRun({ provider: "mock", policy: "restricted" });
  try {
    const seen = [];
    const r = await h.run({ task: "Check that the test suite passes and report", workspace: ok, verification: { required: ["pytest"] }, onEvent: (e) => seen.push(e.type) });
    assert.equal(r.status, "COMPLETED", r.error);
    assert.equal(r.acceptance.passed, true);
    assert.ok(r.acceptance.round.some((v) => v.type === "pytest" && v.passed));
    assert.ok(seen.includes("acceptance.evaluated"), "live events were delivered");
    assert.ok(!fs.existsSync(path.join(r.runDir, ".env")), "secret files are not imported");
    assert.ok(!fs.existsSync(path.join(r.runDir, "node_modules")), "dependency folders are not imported");
    assert.equal(fs.readFileSync(path.join(ok, "calc.py"), "utf8"), "def add(a, b):\n    return a + b\n");
    assert.ok(!fs.existsSync(path.join(ok, ".git")), "the source directory is never modified");
    const jsonl = await h.exportAudit(r.id, { format: "jsonl" });
    const head = JSON.parse(jsonl.split("\n")[0]);
    assert.equal(head.integrity.valid, true);
    assert.ok(jsonl.trim().split("\n").length > 10);
  } finally {
    await h.close({ endPool: false });
  }
});

test("SDK: a defect the model cannot fix ends FAILED, never COMPLETED", { skip: SKIP }, async () => {
  const h = new AegisRun({ provider: "mock", policy: "restricted" });
  try {
    const r = await h.run({ task: "Fix the failing tests in this repository", workspace: broken, retry: { limit: 2, backoffMs: 10 } });
    assert.equal(r.status, "FAILED");
    assert.notEqual(r.acceptance?.passed, true);
    const v = await h.verify(r.id);
    assert.equal(v.find((x) => x.type === "pytest").passed, false, "independent re-verification agrees");
  } finally {
    await h.close({ endPool: false });
  }
});

test("SDK: provider must be explicit and unsafe sandbox needs acknowledgement", () => {
  assert.throws(() => new AegisRun({ sandbox: "unsafe-process" }), /allowUnsafeSandbox/);
  assert.throws(() => new AegisRun({ baseUrl: "http://x" }), /token/);
  return assert.rejects(() => new AegisRun({}).run({ task: "t", workspace: ok }), /provider is required/);
});

const cli = (args) => spawnSync(process.execPath, [path.resolve("bin/aegisrun.js"), ...args], { encoding: "utf8", env: { ...process.env }, timeout: 300000 });

test("CLI: plan, run (exit code reflects the verdict), status, export", { skip: SKIP }, () => {
  const p = cli(["plan", "--task", "Fix the failing tests", "--workspace", broken, "--provider", "mock", "--json"]);
  assert.equal(p.status, 0, p.stderr);
  const plan = JSON.parse(p.stdout);
  assert.ok(plan.dag.ok);
  assert.ok(plan.steps.some((s) => s.kind === "verify"));
  const good = cli(["run", "--task", "Check that the test suite passes and report", "--workspace", ok, "--provider", "mock", "--policy", "restricted", "--yes", "--json"]);
  assert.equal(good.status, 0, good.stderr);
  const res = JSON.parse(good.stdout);
  assert.equal(res.status, "COMPLETED");
  const bad = cli(["run", "--task", "Fix the failing tests in this repository", "--workspace", broken, "--provider", "mock", "--policy", "restricted", "--yes", "--json"]);
  assert.equal(bad.status, 1, "non-COMPLETED runs exit 1");
  const st = cli(["status", res.id, "--json"]);
  assert.equal(JSON.parse(st.stdout).status, "COMPLETED");
  const out = path.join(tmp, "audit.json");
  assert.equal(cli(["export", res.id, "--out", out]).status, 0);
  assert.equal(JSON.parse(fs.readFileSync(out, "utf8")).integrity.valid, true);
});

test("CLI: missing provider is a usage error", () => {
  const r = cli(["run", "--task", "x y z", "--workspace", ok]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /no provider/);
});

test.after(async () => {
  fs.rmSync(tmp, { recursive: true, force: true });
  await pool.end();
});
