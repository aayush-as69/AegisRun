import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { RUNS_ROOT } from "../../src/lib/harness/sandbox.js";
import { importDirectory } from "../../src/lib/harness/workspace-import.js";
import { changes, patch, applyToSource, prBody, commitMessage } from "../../src/lib/harness/gitflow.js";

fs.mkdirSync(RUNS_ROOT, { recursive: true });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aeggit-"));
const made = [];
const git = (cwd, ...a) => spawnSync("git", ["-C", cwd, ...a], { encoding: "utf8" });
function sourceRepo(name) {
  const d = path.join(tmp, name);
  fs.mkdirSync(path.join(d, "src"), { recursive: true });
  fs.writeFileSync(path.join(d, "src", "calc.py"), "def add(a, b):\n    return a - b\n");
  fs.writeFileSync(path.join(d, "README.md"), "calc\n");
  fs.writeFileSync(path.join(d, "old.txt"), "to be removed\n");
  git(d, "init", "-q", "-b", "main");
  git(d, "config", "user.name", "Repo Owner");
  git(d, "config", "user.email", "owner@example.com");
  git(d, "add", "-A");
  git(d, "commit", "-q", "-m", "initial");
  return d;
}
function executionFrom(src, status = "COMPLETED") {
  const id = `exec_git${Math.random().toString(36).slice(2, 9)}`;
  const imp = importDirectory(id, src);
  made.push(imp.dir);
  const run = imp.dir;
  // what an agent would do: fix, add, delete, plus harness/caches that must not leak into the patch
  fs.writeFileSync(path.join(run, "src", "calc.py"), "def add(a, b):\n    return a + b\n");
  fs.writeFileSync(path.join(run, "src", "util.py"), "X = 1\n");
  fs.rmSync(path.join(run, "old.txt"));
  fs.writeFileSync(path.join(run, "AEGIS_REPORT.md"), "report\n");
  fs.mkdirSync(path.join(run, "src", "__pycache__"));
  fs.writeFileSync(path.join(run, "src", "__pycache__", "calc.pyc"), "x");
  return { id, status, runDir: run, task: "Fix the add function\nso tests pass", provider: "mock", model: "m", config: { importedFrom: { path: imp.source } } };
}

test("changes and patch describe exactly the agent's edits, not harness artefacts or caches", () => {
  const ex = executionFrom(sourceRepo("a"));
  const files = changes(ex.runDir);
  assert.deepEqual(files.map((f) => `${f.status} ${f.path}`).sort(), ["A src/util.py", "D old.txt", "M src/calc.py"]);
  assert.deepEqual(files.find((f) => f.path === "src/calc.py"), { path: "src/calc.py", from: undefined, status: "M", additions: 1, deletions: 1, binary: false });
  const p = patch(ex.runDir);
  assert.match(p, /\+    return a \+ b/);
  assert.ok(!p.includes("AEGIS_REPORT") && !p.includes("__pycache__"));
  assert.match(patch(ex.runDir, "src/calc.py"), /^diff --git a\/src\/calc.py/);
});

test("apply writes the verified change into the source directory", () => {
  const src = sourceRepo("b");
  const r = applyToSource({ execution: executionFrom(src) });
  assert.equal(r.applied, true);
  assert.match(fs.readFileSync(path.join(src, "src", "calc.py"), "utf8"), /a \+ b/);
  assert.ok(fs.existsSync(path.join(src, "src", "util.py")));
  assert.ok(!fs.existsSync(path.join(src, "old.txt")));
  assert.ok(!fs.existsSync(path.join(src, "AEGIS_REPORT.md")));
  assert.equal(git(src, "rev-parse", "--abbrev-ref", "HEAD").stdout.trim(), "main", "no branch was created");
});

test("apply on a new branch commits as the repository's own user, with no tool attribution, and never pushes", () => {
  const src = sourceRepo("c");
  const ex = executionFrom(src);
  const r = applyToSource({ execution: ex, branch: true, commit: true });
  assert.equal(r.branch, `aegisrun/${ex.id}`);
  assert.equal(git(src, "rev-parse", "--abbrev-ref", "HEAD").stdout.trim(), r.branch);
  const log = git(src, "log", "-1", "--format=%an <%ae>%n%B").stdout;
  assert.match(log, /^Repo Owner <owner@example.com>/);
  assert.match(log, /Fix the add function so tests pass/);
  assert.ok(!/co-authored-by|generated (by|with)/i.test(log));
  assert.equal(git(src, "status", "--porcelain").stdout.trim(), "", "everything committed");
  assert.equal(git(src, "remote").stdout.trim(), "", "no remote involved");
});

test("refusals: unverified run, source changed since import, dirty repo for a branch, not imported locally", () => {
  const src = sourceRepo("d");
  assert.throws(() => applyToSource({ execution: executionFrom(src, "FAILED") }), /only verified changes/);
  const ex = executionFrom(src);
  fs.writeFileSync(path.join(src, "src", "calc.py"), "def add(a, b):\n    return 0\n");
  assert.throws(() => applyToSource({ execution: ex }), /changed in the source since import/);
  git(src, "checkout", "--", "src/calc.py");
  fs.writeFileSync(path.join(src, "src", "util.py"), "user's own file\n");
  assert.throws(() => applyToSource({ execution: ex }), /added by the execution, but it now exists/);
  fs.rmSync(path.join(src, "src", "util.py"));
  fs.writeFileSync(path.join(src, "README.md"), "local edit\n");
  assert.throws(() => applyToSource({ execution: ex, branch: true }), /uncommitted changes/);
  assert.throws(() => applyToSource({ execution: { ...ex, config: {} } }), /not imported from a local directory/);
  assert.throws(() => applyToSource({ execution: ex, branch: "bad..name" }), /./);
});

test("PR body is built from recorded evidence", () => {
  const ex = executionFrom(sourceRepo("e"));
  const files = changes(ex.runDir);
  const pr = prBody({ execution: ex, files, acceptance: { passed: true, round: [{ type: "pytest", passed: true, exitCode: 0 }] }, transitions: [{ to: "RETRYING" }] });
  assert.equal(pr.title, "Fix the add function so tests pass");
  assert.match(pr.body, /\| `pytest` \| pass \| 0 \|/);
  assert.match(pr.body, /`src\/calc.py` \(M, \+1\/−1\)/);
  assert.match(pr.body, /Recovery attempts: 1/);
  assert.ok(!/co-authored-by/i.test(pr.body + commitMessage(ex, files)));
});

test.after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});
