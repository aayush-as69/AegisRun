#!/usr/bin/env node
// Unified test command: `npm test`.
//   1. unit + security tests (always; container tests skip with a reason if Docker/the sandbox image is missing)
//   2. integration tests against PostgreSQL (TEST_DATABASE_URL, else DATABASE_URL) after applying migrations
// Prints real counts. Exits non-zero on any failure. Never reports skipped suites as passed.
import "dotenv/config";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { migrate } from "./migrate.mjs";

const root = path.resolve(import.meta.dirname, "..");
const list = (d) => (fs.existsSync(path.join(root, d)) ? fs.readdirSync(path.join(root, d)).filter((f) => f.endsWith(".test.mjs")).map((f) => path.join(d, f)) : []);
const summary = [];

function run(name, files, env = {}) {
  if (!files.length) return;
  const r = spawnSync(process.execPath, ["--test", "--test-concurrency=1", ...files], { cwd: root, env: { ...process.env, AEGIS_QUIET: "1", ...env }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const out = (r.stdout || "") + (r.stderr || "");
  const n = (k) => Number(new RegExp(`^# ${k} (\\d+)`, "m").exec(out)?.[1] ?? 0);
  const res = { name, tests: n("tests"), pass: n("pass"), fail: n("fail"), skipped: n("skipped"), code: r.status };
  summary.push(res);
  const failures = out.split("\n").filter((l) => /^\s*not ok /.test(l));
  const skips = out.split("\n").filter((l) => /# SKIP/.test(l));
  console.log(`\n== ${name}: ${res.pass}/${res.tests} passed, ${res.fail} failed, ${res.skipped} skipped`);
  for (const s of skips) console.log(`   skip: ${s.trim()}`);
  if (res.fail || r.status !== 0) {
    for (const f of failures) console.log(`   ${f.trim()}`);
    if (process.env.AEGIS_TEST_VERBOSE !== "0") console.log(out.split("\n").filter((l) => /error:|expected|actual|Error/.test(l)).slice(0, 40).join("\n"));
  }
}

run("unit + security", list("tests/unit"));

const url = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
let dbOk = false;
if (url) {
  const c = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try {
    await c.connect();
    await c.end();
    dbOk = true;
  } catch (e) {
    console.log(`\n== integration: SKIPPED (database not reachable: ${e.message})`);
  }
} else console.log("\n== integration: SKIPPED (set TEST_DATABASE_URL or DATABASE_URL)");
if (dbOk) {
  await migrate({ url, log: () => {} });
  run("integration", list("tests/integration"), { DATABASE_URL: url });
}

// 3. Browser end-to-end (needs a production build and Chromium; skipped with the reason otherwise).
if (dbOk && process.env.AEGIS_E2E !== "0") {
  const { runE2E } = await import("./run-e2e.mjs");
  const r = await runE2E({ quiet: true });
  if (r.skipped) {
    console.log(`\n== e2e: SKIPPED (${r.skipped})`);
    // In CI the browser suite is required: a skip there is a failure, never a silent pass.
    if (process.env.CI) summary.push({ name: "e2e", tests: 0, pass: 0, fail: 1, skipped: 0, code: 1 });
  }
  else {
    const n = (k) => Number(new RegExp(`^# ${k} (\\d+)`, "m").exec(r.out)?.[1] ?? 0);
    const res = { name: "e2e", tests: n("tests"), pass: n("pass"), fail: n("fail"), skipped: n("skipped"), code: r.code };
    summary.push(res);
    console.log(`\n== e2e: ${res.pass}/${res.tests} passed, ${res.fail} failed, ${res.skipped} skipped`);
    if (res.fail || r.code !== 0) for (const l of r.out.split("\n").filter((x) => /^\s*not ok |expected|actual|Error|error:/.test(x)).slice(0, 30)) console.log(`   ${l.trim()}`);
  }
}

const tot = summary.reduce((a, s) => ({ tests: a.tests + s.tests, pass: a.pass + s.pass, fail: a.fail + s.fail, skipped: a.skipped + s.skipped }), { tests: 0, pass: 0, fail: 0, skipped: 0 });
console.log(`\nTOTAL: ${tot.pass}/${tot.tests} passed, ${tot.fail} failed, ${tot.skipped} skipped${dbOk ? "" : " (integration suite not run)"}`);
process.exit(summary.some((s) => s.fail || s.code !== 0) ? 1 : 0);
