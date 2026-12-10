import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { RUNS_ROOT } from "../../src/lib/harness/sandbox.js";
import { gitInit } from "../../src/lib/harness/fixtures.js";
import { snapshotWorkspace, restoreWorkspace, workspaceDigest, cloneForFork, snapshotFiles } from "../../src/lib/harness/snapshot.js";
import { SAFE_GIT_ARGS, safeGitEnv } from "../../src/lib/harness/tools.js";

fs.mkdirSync(RUNS_ROOT, { recursive: true });
const ws = fs.mkdtempSync(path.join(RUNS_ROOT, "snap_"));
const w = (rel, c) => (fs.mkdirSync(path.dirname(path.join(ws, rel)), { recursive: true }), fs.writeFileSync(path.join(ws, rel), c));
const git = (root, ...a) => spawnSync("git", [...SAFE_GIT_ARGS, "-C", root, ...a], { encoding: "utf8", env: safeGitEnv() }).stdout.trim();
w("app/main.py", "v1\n");
w("README.md", "readme\n");
w(".gitignore", "*.log\n");
gitInit(ws);
const head0 = git(ws, "rev-parse", "HEAD");

test("snapshot captures edits, new files and ignored files without moving HEAD or the index", () => {
  w("app/main.py", "v2\n");
  w("app/new.py", "new\n");
  w("debug.log", "ignored but captured\n");
  const before = workspaceDigest(ws);
  const statusBefore = git(ws, "status", "--porcelain");
  const sha = snapshotWorkspace(ws, "t1");
  assert.match(sha, /^[0-9a-f]{40}$/);
  assert.equal(git(ws, "rev-parse", "HEAD"), head0, "HEAD must not move (git-diff validator compares against it)");
  assert.equal(git(ws, "status", "--porcelain"), statusBefore, "the real index is untouched");
  assert.ok(snapshotFiles(ws, sha).includes("debug.log"));
  assert.equal(git(ws, "rev-parse", "refs/aegis/checkpoints/t1"), sha);

  // later changes: edit, delete, add, new directory
  w("app/main.py", "v3 broken\n");
  fs.rmSync(path.join(ws, "README.md"));
  w("junk/deep/x.txt", "junk\n");
  assert.notEqual(workspaceDigest(ws), before);
  const r = restoreWorkspace(ws, sha);
  assert.equal(workspaceDigest(ws), before, "restored tree is byte-identical to the snapshot");
  assert.ok(r.removed >= 1);
  assert.ok(!fs.existsSync(path.join(ws, "junk")), "empty directories left by removed files are pruned");
  assert.equal(git(ws, "rev-parse", "HEAD"), head0);
});

test("fork clone keeps the original import as HEAD and the snapshot as the working tree", () => {
  const sha = snapshotWorkspace(ws, "t2");
  const id = `exec_fk${Date.now().toString(36)}`;
  const dst = cloneForFork(ws, sha, id);
  try {
    assert.equal(workspaceDigest(dst), workspaceDigest(ws));
    assert.equal(git(dst, "rev-parse", "HEAD"), head0);
    assert.match(git(dst, "diff", "--name-only", "HEAD"), /app\/main\.py/, "git diff in the fork shows changes relative to the original import");
  } finally {
    fs.rmSync(dst, { recursive: true, force: true });
  }
});

test("restore rejects bad ids and non-run directories", () => {
  assert.throws(() => restoreWorkspace(ws, "HEAD; rm -rf /"), /invalid snapshot id/);
  assert.throws(() => restoreWorkspace(ws, "0".repeat(40)), /failed/);
  assert.throws(() => snapshotWorkspace("/tmp", "x"), /only taken of run directories/);
  assert.throws(() => snapshotWorkspace(ws, "../x"), /invalid snapshot label/);
});

test.after(() => fs.rmSync(ws, { recursive: true, force: true }));
