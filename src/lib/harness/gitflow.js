// Git-native workflows over an execution's run directory.
//
//   changes / patch     what the agent changed relative to the original import (HEAD of the run repo), as a file list,
//                       per-file unified diffs, or one binary-safe patch. Harness artefacts are excluded.
//   applyToSource       put a VERIFIED change back into the local directory it was imported from: conflict check against
//                       the import, optional new branch + commit in the user's own repository (as the user). Never pushes.
//   prBody              a pull-request description built from recorded evidence.
//   importGitHub        shallow-clone a public GitHub repository, then import it like a local directory.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { SAFE_GIT_ARGS, safeGitEnv } from "./tools.js";
import { DATA_DIR } from "./sandbox.js";

const EXCLUDE = [":(exclude)AEGIS_REPORT.md", ":(exclude)**/__pycache__/**", ":(exclude).pytest_cache/**", ":(exclude)node_modules/**", ":(exclude)target/**"];

function runGit(cwd, args, { env, input, user = false } = {}) {
  fs.mkdirSync(path.join(DATA_DIR, "git-home"), { recursive: true });
  // Run directories are agent-influenced: hardened git. The user's own repository: their normal git (their identity,
  // their config), with hooks still allowed because that is how their repository behaves for them.
  const r = user
    ? spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env }, input, maxBuffer: 256 * 1024 * 1024 })
    : spawnSync("git", [...SAFE_GIT_ARGS, "-C", cwd, ...args], { encoding: "utf8", env: { ...safeGitEnv(), ...env }, input, maxBuffer: 256 * 1024 * 1024 });
  return { code: r.status ?? 1, out: r.stdout || "", err: (r.stderr || r.error?.message || "").trim() };
}
const must = (r, what) => {
  if (r.code !== 0) throw new Error(`${what}: ${r.err.split("\n")[0] || `exit ${r.code}`}`);
  return r.out;
};

/** Stage the whole working tree into a private index (the run repo's real index and HEAD are untouched). */
function withTreeIndex(root, fn) {
  const idx = path.join(os.tmpdir(), `aegis-diff-${crypto.randomBytes(6).toString("hex")}`);
  try {
    const env = { GIT_INDEX_FILE: idx };
    must(runGit(root, ["read-tree", "HEAD"], { env }), "read-tree");
    must(runGit(root, ["add", "-A", "--", ".", ...EXCLUDE], { env }), "git add");
    return fn(env);
  } finally {
    fs.rmSync(idx, { force: true });
  }
}

/** Changed files relative to the original import: [{ path, status: A|M|D|R, additions, deletions, binary }]. */
export function changes(root) {
  return withTreeIndex(root, (env) => {
    const ns = must(runGit(root, ["diff", "--cached", "--name-status", "-M", "HEAD"], { env }), "diff");
    const num = must(runGit(root, ["diff", "--cached", "--numstat", "-M", "HEAD"], { env }), "diff");
    const stats = new Map();
    for (const l of num.split("\n").filter(Boolean)) {
      const [a, d, ...p] = l.split("\t");
      stats.set(p.join("\t").replace(/^.*=> /, "").replace(/[{}]/g, ""), { additions: a === "-" ? 0 : +a, deletions: d === "-" ? 0 : +d, binary: a === "-" });
    }
    return ns
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const [st, ...p] = l.split("\t");
        const file = p.at(-1);
        return { path: file, from: st.startsWith("R") ? p[0] : undefined, status: st[0], ...(stats.get(file) || { additions: 0, deletions: 0, binary: false }) };
      });
  });
}

/** Unified diff (one file or all), binary-safe. */
export function patch(root, file = null) {
  return withTreeIndex(root, (env) => must(runGit(root, ["diff", "--cached", "--binary", "-M", "HEAD", "--", ...(file ? [file] : ["."]), ...(file ? [] : EXCLUDE)], { env }), "diff"));
}

/** Content hashes of the ORIGINAL (imported) versions of the given paths, from the run repo's HEAD. */
function importedBlob(root, rel) {
  const r = runGit(root, ["rev-parse", `HEAD:${rel}`]);
  return r.code === 0 ? r.out.trim() : null;
}
function blobOfFile(abs) {
  if (!fs.existsSync(abs)) return null;
  const buf = fs.readFileSync(abs);
  return crypto.createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");
}

/**
 * Apply an execution's verified change to the directory it was imported from.
 * Refuses when: the execution is not COMPLETED; it was not imported from a local directory; any touched file in the
 * source differs from what was imported (someone changed it since: conflict); or, with a branch, the source repository
 * has uncommitted changes. Never pushes.
 */
export function applyToSource({ execution, branch = null, commit = false, message = null }) {
  if (execution.status !== "COMPLETED") throw new Error(`only verified changes can be applied: ${execution.id} is ${execution.status}`);
  const src = execution.config?.importedFrom?.path;
  if (!src) throw new Error(`${execution.id} was not imported from a local directory; export the patch instead`);
  if (!fs.existsSync(src)) throw new Error(`source directory ${src} no longer exists`);
  const root = execution.runDir;
  const files = changes(root);
  if (!files.length) return { applied: false, files: [], note: "no changes to apply" };

  const conflicts = [];
  for (const f of files) {
    for (const rel of [f.from, f.path].filter(Boolean)) {
      const original = importedBlob(root, rel);
      const now = blobOfFile(path.join(src, rel));
      if (f.status === "A" && rel === f.path) {
        if (now !== null) conflicts.push(`${rel} (added by the execution, but it now exists in the source)`);
      } else if (original !== now) conflicts.push(`${rel} (changed in the source since import)`);
    }
  }
  if (conflicts.length) throw Object.assign(new Error(`conflicts with the source directory:\n  ${conflicts.join("\n  ")}`), { conflicts });

  const isRepo = runGit(src, ["rev-parse", "--is-inside-work-tree"], { user: true }).out.trim() === "true";
  if ((branch || commit) && !isRepo) throw new Error(`${src} is not a git repository; apply without --branch/--commit`);
  if (branch || commit) {
    const dirty = runGit(src, ["status", "--porcelain"], { user: true }).out.trim();
    if (dirty) throw new Error(`${src} has uncommitted changes; commit or stash them first`);
  }
  const diff = patch(root);
  const check = runGit(src, ["apply", "--check", "--whitespace=nowarn", "-"], { input: diff, user: true });
  if (check.code !== 0) throw new Error(`patch does not apply cleanly: ${check.err.split("\n")[0]}`);

  let branchName = null;
  if (branch) {
    branchName = branch === true ? `aegisrun/${execution.id}` : branch;
    if (!/^[A-Za-z0-9._/-]+$/.test(branchName) || branchName.includes("..")) throw new Error(`invalid branch name '${branchName}'`);
    must(runGit(src, ["switch", "-c", branchName], { user: true }), "create branch");
  }
  must(runGit(src, ["apply", "--whitespace=nowarn", ...(isRepo && (branch || commit) ? ["--index"] : []), "-"], { input: diff, user: true }), "apply");
  let sha = null;
  if (commit || branch) {
    const msg = message || commitMessage(execution, files);
    const c = runGit(src, ["commit", "-q", "-F", "-"], { input: msg, user: true });
    if (c.code !== 0) throw new Error(`commit failed (is user.name/user.email set for this repository?): ${c.err.split("\n")[0]}`);
    sha = runGit(src, ["rev-parse", "HEAD"], { user: true }).out.trim();
  }
  return { applied: true, source: src, files, branch: branchName, commit: sha };
}

const firstLine = (t) => String(t).replace(/\s+/g, " ").trim(); // whole task, one line

export function commitMessage(execution, files) {
  const subject = firstLine(execution.task).slice(0, 68) || "Apply verified change";
  return `${subject}\n\n${files.map((f) => `${f.status} ${f.path}`).join("\n")}\n\nVerified by acceptance checks in execution ${execution.id}.\n`;
}

/** Pull-request title and body from recorded evidence. Never pushes or opens anything. */
export function prBody({ execution, files, acceptance, transitions = [] }) {
  const title = firstLine(execution.task).slice(0, 72);
  const rows = (acceptance?.round || []).map((v) => `| \`${v.type}\` | ${v.passed ? "pass" : "FAIL"} | ${v.exitCode} |`).join("\n");
  const changed = files.map((f) => `- \`${f.path}\` (${f.status}${f.binary ? ", binary" : `, +${f.additions}/−${f.deletions}`})`).join("\n");
  const retries = transitions.filter((t) => t.to === "RETRYING").length;
  const body = `## What changed

${changed || "_No file changes._"}

## Why

${execution.task}

## Verification

Final verification round (acceptance tests sealed outside the agent's workspace and restored before running):

| Check | Result | Exit code |
|---|---|---|
${rows || "| (none recorded) | | |"}

Acceptance gate: **${acceptance?.passed ? "passed" : "not passed"}**${acceptance?.reasons?.length ? ` (${acceptance.reasons.join("; ")})` : ""}.
Recovery attempts: ${retries}. Execution \`${execution.id}\` (${execution.provider}/${execution.model}); the full audit trail can be exported with \`aegisrun export ${execution.id}\`.
`;
  return { title, body };
}

/** Shallow-clone a public GitHub repository to a temporary directory. Returns { dir, url, commit }. */
export function cloneGitHub(spec) {
  const m = /^(?:github:|https:\/\/github\.com\/)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:#([A-Za-z0-9_./-]+))?\/?$/.exec(spec);
  if (!m) throw new Error("expected github:owner/repo[#ref] or https://github.com/owner/repo[.git][#ref]");
  const [, owner, repo, ref] = m;
  const url = `https://github.com/${owner}/${repo}.git`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aegis-gh-"));
  const r = spawnSync("git", ["-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "core.hooksPath=/dev/null", "clone", "--depth", "1", "--quiet", ...(ref ? ["--branch", ref] : []), "--", url, dir], {
    encoding: "utf8", env: { ...safeGitEnv(), GIT_TERMINAL_PROMPT: "0", ...(process.env.HTTPS_PROXY ? { HTTPS_PROXY: process.env.HTTPS_PROXY } : {}) }, timeout: 300_000,
  });
  if (r.status !== 0) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw new Error(`git clone ${url} failed: ${(r.stderr || r.error?.message || "").trim().split("\n")[0]}`);
  }
  const commit = spawnSync("git", [...SAFE_GIT_ARGS, "-C", dir, "rev-parse", "HEAD"], { encoding: "utf8", env: safeGitEnv() }).stdout.trim();
  return { dir, url, commit, owner, repo, ref: ref || null };
}
