// Workspace snapshots for checkpoints, stored as git objects inside the run directory's repository.
//
// A snapshot is a commit built from a private index file (outside the workspace) and kept alive by a ref under
// refs/aegis/. HEAD and the real index are never touched, so the git-diff validator still compares against the
// original import. Ignored files are included (-f): a snapshot must capture everything the agent could have changed.
// Only the host writes .git (it is read-only inside sandbox containers) and git runs with the hardened config.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { SAFE_GIT_ARGS, safeGitEnv } from "./tools.js";
import { RUNS_ROOT, DATA_DIR } from "./sandbox.js";

const SKIP = new Set([".git", "__pycache__", ".pytest_cache"]);

function git(root, args, { env = {}, input } = {}) {
  fs.mkdirSync(path.join(DATA_DIR, "git-home"), { recursive: true });
  const r = spawnSync("git", [...SAFE_GIT_ARGS, "-C", root, ...args], { encoding: "utf8", env: { ...safeGitEnv(), ...env }, input, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${(r.stderr || r.error?.message || "").trim().split("\n")[0]}`);
  return r.stdout.trim();
}

const ident = { GIT_AUTHOR_NAME: "AegisRun", GIT_AUTHOR_EMAIL: "aegisrun@localhost", GIT_COMMITTER_NAME: "AegisRun", GIT_COMMITTER_EMAIL: "aegisrun@localhost" };
const tmpIndex = () => path.join(os.tmpdir(), `aegis-idx-${crypto.randomBytes(6).toString("hex")}`);
const assertRunDir = (root) => {
  const real = fs.realpathSync(root);
  if (!real.startsWith(fs.realpathSync(RUNS_ROOT) + path.sep)) throw new Error("snapshots are only taken of run directories");
  return real;
};

/** Snapshot the working tree. Returns the commit sha. */
export function snapshotWorkspace(root, label) {
  root = assertRunDir(root);
  if (!/^[a-z0-9_.-]+$/i.test(label)) throw new Error("invalid snapshot label");
  const idx = tmpIndex();
  try {
    const env = { GIT_INDEX_FILE: idx, ...ident };
    git(root, ["add", "-A", "-f", "--", ".", ":(exclude)__pycache__", ":(exclude)**/__pycache__", ":(exclude).pytest_cache"], { env });
    const tree = git(root, ["write-tree"], { env });
    const sha = git(root, ["commit-tree", tree, "-p", "HEAD", "-m", `aegis checkpoint ${label}`], { env });
    git(root, ["update-ref", `refs/aegis/checkpoints/${label}`, sha]);
    return sha;
  } finally {
    fs.rmSync(idx, { force: true });
  }
}

/** Files in a snapshot (relative paths). */
export function snapshotFiles(root, sha) {
  return git(assertRunDir(root), ["ls-tree", "-r", "--name-only", sha]).split("\n").filter(Boolean);
}

function listWorkspace(root, dir = "", out = []) {
  for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    if (!dir && SKIP.has(e.name)) continue;
    if (SKIP.has(e.name) && e.isDirectory()) continue;
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (e.isDirectory() && !e.isSymbolicLink()) listWorkspace(root, rel, out);
    else out.push(rel);
  }
  return out;
}

/**
 * Make the working tree exactly equal to a snapshot: files are rewritten from the snapshot and anything not in it is
 * removed. HEAD and the real index are untouched. Returns { restored, removed }.
 */
export function restoreWorkspace(root, sha) {
  root = assertRunDir(root);
  if (!/^[0-9a-f]{40,64}$/.test(sha)) throw new Error("invalid snapshot id");
  git(root, ["cat-file", "-e", `${sha}^{commit}`]);
  const keep = new Set(snapshotFiles(root, sha));
  let removed = 0;
  for (const rel of listWorkspace(root)) {
    if (!keep.has(rel)) {
      fs.rmSync(path.join(root, rel), { force: true, recursive: true });
      removed++;
    }
  }
  const idx = tmpIndex();
  try {
    const env = { GIT_INDEX_FILE: idx };
    git(root, ["read-tree", sha], { env });
    git(root, ["checkout-index", "-a", "-f"], { env });
  } finally {
    fs.rmSync(idx, { force: true });
  }
  // prune directories left empty by removals
  const prune = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) if (e.isDirectory() && !SKIP.has(e.name)) prune(path.join(d, e.name));
    if (d !== root && fs.readdirSync(d).length === 0) fs.rmdirSync(d);
  };
  prune(root);
  return { restored: keep.size, removed };
}

/**
 * New run directory for a fork: a copy of the source repository (so the original import stays HEAD and git-diff keeps
 * comparing against it) with the working tree set to the snapshot.
 */
export function cloneForFork(srcRoot, sha, newExecutionId) {
  srcRoot = assertRunDir(srcRoot);
  const dst = path.join(RUNS_ROOT, newExecutionId);
  if (fs.existsSync(dst)) throw new Error("fork target exists");
  fs.mkdirSync(dst, { recursive: true });
  fs.cpSync(path.join(srcRoot, ".git"), path.join(dst, ".git"), { recursive: true });
  git(dst, ["checkout", "-q", "-f", "HEAD", "--", "."]);
  restoreWorkspace(dst, sha);
  return dst;
}

/** Sha-256 over (path, content) of the working tree, excluding caches. Used to prove restore == snapshot. */
export function workspaceDigest(root) {
  const h = crypto.createHash("sha256");
  for (const rel of listWorkspace(root).sort()) {
    h.update(rel + "\0");
    const p = path.join(root, rel);
    h.update(fs.lstatSync(p).isSymbolicLink() ? `link:${fs.readlinkSync(p)}` : fs.readFileSync(p));
    h.update("\0");
  }
  return h.digest("hex");
}
