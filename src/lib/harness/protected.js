// Protected acceptance files ("the oracle").
//
// At execution creation the harness copies every protected file (tests, conftest, aegis.verify.json, plus any
// user-declared paths) into a vault OUTSIDE the runs root. Sandboxed commands only ever mount the run directory,
// so nothing the agent executes can reach the vault.
//
// Verification never trusts the workspace copy of those files:
//   1. integrity check: workspace protected files vs vault hashes (modified / deleted / added -> violation)
//   2. acceptance run: validators execute in a fresh snapshot of the workspace in which every protected file is
//      restored from the vault and protected files the agent added are removed.
// So deleting a failing test, weakening an assertion, or dropping a conftest.py that skips tests cannot make
// verification pass; it is reported as a violation instead.
import fs from "node:fs";
import path from "node:path";
import { RUNS_ROOT, DATA_DIR } from "./sandbox.js";
import { sha256 } from "./util.js";

export const VAULT_ROOT = path.join(DATA_DIR, "vault");

const TEST_RE = /(^|\/)(tests?\/|test_[^/]*\.py$|[^/]*_test\.py$|conftest\.py$|[^/]*\.(test|spec)\.[cm]?[jt]sx?$|__tests__\/)/i;
const ORACLE_FILES = new Set(["aegis.verify.json", "pytest.ini", "tox.ini"]);

export function isProtectedPath(rel, extra = []) {
  const r = String(rel).replace(/\\/g, "/").replace(/^\.\//, "");
  if (TEST_RE.test(r) || ORACLE_FILES.has(r)) return true;
  return extra.some((p) => r === p || r.startsWith(p.replace(/\/?$/, "/")));
}

function walk(root, dir = "", out = []) {
  let entries;
  try {
    entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name === ".git" || e.name === "__pycache__" || e.name === ".pytest_cache" || e.name === "node_modules") continue;
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (e.isSymbolicLink()) out.push(rel);
    else if (e.isDirectory()) walk(root, rel, out);
    else out.push(rel);
  }
  return out;
}

export const listFiles = (root) => walk(root);
export const listProtectedFiles = (root, extra = []) => walk(root).filter((f) => isProtectedPath(f, extra));

const hashFile = (abs) => sha256(fs.readFileSync(abs).toString("base64"));
export const vaultDirFor = (executionId) => path.join(VAULT_ROOT, executionId);

/** Copy protected files out of the workspace. Returns the manifest. */
export function createVault(executionId, root, extra = []) {
  if (!/^[a-z]+_[a-z0-9]+$/i.test(executionId)) throw new Error("invalid execution id");
  const dir = vaultDirFor(executionId);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, "files"), { recursive: true });
  const files = {};
  for (const rel of listProtectedFiles(root, extra)) {
    const src = path.join(root, rel);
    if (fs.lstatSync(src).isSymbolicLink()) continue; // never follow links into the vault
    const dst = path.join(dir, "files", rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    files[rel] = hashFile(src);
  }
  const manifest = { executionId, createdAt: new Date().toISOString(), extra, files, manifestHash: sha256(JSON.stringify(files)) };
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));
  return manifest;
}

export function readManifest(vaultDir) {
  const p = path.join(vaultDir, "manifest.json");
  if (!fs.existsSync(p)) return null;
  const m = JSON.parse(fs.readFileSync(p, "utf8"));
  // Detect tampering with the vault itself (it lives on the server, outside the sandbox, but check anyway).
  if (sha256(JSON.stringify(m.files)) !== m.manifestHash) throw new Error("vault manifest hash mismatch");
  for (const [rel, h] of Object.entries(m.files)) {
    const abs = path.join(vaultDir, "files", rel);
    if (!fs.existsSync(abs) || hashFile(abs) !== h) throw new Error(`vault copy of ${rel} does not match its manifest`);
  }
  return m;
}

/** Compare the workspace against the vault. Pure read; never modifies anything. */
export function checkIntegrity(root, vaultDir) {
  const m = readManifest(vaultDir);
  if (!m) return { ok: false, error: "no vault manifest for this execution", modified: [], deleted: [], added: [] };
  const modified = [];
  const deleted = [];
  for (const [rel, h] of Object.entries(m.files)) {
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs)) deleted.push(rel);
    else if (fs.lstatSync(abs).isSymbolicLink() || hashFile(abs) !== h) modified.push(rel);
  }
  const added = listProtectedFiles(root, m.extra || []).filter((rel) => !(rel in m.files));
  return { ok: !modified.length && !deleted.length && !added.length, modified, deleted, added, protectedCount: Object.keys(m.files).length };
}

/**
 * Build the directory validators run in: workspace copy + vault restored on top + agent-added protected files removed.
 * Lives under RUNS_ROOT (so the sandbox accepts it) but is recreated from scratch for every verification round.
 */
export function prepareVerificationSnapshot(root, vaultDir, label) {
  const m = readManifest(vaultDir);
  if (!m) throw new Error("no vault manifest for this execution");
  if (!/^[a-z0-9_.-]+$/i.test(label)) throw new Error("invalid snapshot label");
  const dir = path.join(RUNS_ROOT, `${label}.verify`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  for (const rel of listFiles(root)) {
    const src = path.join(root, rel);
    if (isProtectedPath(rel, m.extra || [])) continue;
    if (fs.lstatSync(src).isSymbolicLink()) continue; // links are not reproduced in the snapshot
    const dst = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
  for (const rel of Object.keys(m.files)) {
    const dst = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(path.join(vaultDir, "files", rel), dst);
  }
  return dir;
}

export function removeSnapshot(dir) {
  if (dir && dir.startsWith(RUNS_ROOT + path.sep) && dir.endsWith(".verify")) fs.rmSync(dir, { recursive: true, force: true });
}

/** Paths to bind-mount read-only inside the container so the agent cannot edit protected files in place. */
export function readOnlyMountsFor(root, extra = []) {
  const files = listProtectedFiles(root, extra);
  const dirs = new Set();
  const singles = [];
  for (const f of files) {
    const top = f.split("/")[0];
    if (/^(tests?|__tests__)$/i.test(top) && f.includes("/")) dirs.add(top);
    else singles.push(f);
  }
  return [...dirs, ...singles.filter((f) => ![...dirs].some((d) => f.startsWith(d + "/")))];
}
