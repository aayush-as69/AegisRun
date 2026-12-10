// Local repository import: copy a directory from the machine running the CLI/SDK into a fresh, git-initialised run
// directory. The original is never modified. Only the local CLI/SDK can import paths; the HTTP API accepts registered
// workspaces only, so remote callers cannot make the server read arbitrary directories.
import fs from "node:fs";
import path from "node:path";
import { RUNS_ROOT } from "./sandbox.js";
import { gitInit } from "./fixtures.js";

const SKIP_DIRS = new Set([".git", "node_modules", "__pycache__", ".pytest_cache", ".venv", "venv", ".mypy_cache", ".ruff_cache", ".next", "dist", "build", ".aegis", ".tox", "target"]);
const SECRET_RE = /^(\.env(\..*)?|id_(rsa|ed25519|ecdsa|dsa)(\.pub)?|.*\.(pem|key|p12|pfx)|\.npmrc|\.pypirc|\.netrc|\.git-credentials)$/i;

export const IMPORT_LIMITS = Object.freeze({ maxFiles: 20000, maxFileBytes: 20 * 1024 * 1024, maxTotalBytes: 300 * 1024 * 1024 });

export function importDirectory(executionId, sourceDir, limits = IMPORT_LIMITS) {
  const src = fs.realpathSync(path.resolve(sourceDir));
  if (!fs.statSync(src).isDirectory()) throw new Error(`${sourceDir} is not a directory`);
  if (src === "/" || src === fs.realpathSync(RUNS_ROOT.replace(/[/\\]runs$/, "")) || src.startsWith(RUNS_ROOT)) throw new Error(`refusing to import ${src}`);
  const dir = path.join(RUNS_ROOT, executionId);
  fs.mkdirSync(dir, { recursive: true });
  const skipped = { secrets: [], symlinks: 0, dirs: 0, large: [] };
  let files = 0;
  let bytes = 0;
  const stack = [""];
  while (stack.length) {
    const rel = stack.pop();
    for (const e of fs.readdirSync(path.join(src, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) {
        skipped.symlinks++;
        continue;
      }
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) skipped.dirs++;
        else stack.push(r);
        continue;
      }
      if (!e.isFile()) continue;
      if (SECRET_RE.test(e.name)) {
        skipped.secrets.push(r);
        continue;
      }
      const size = fs.statSync(path.join(src, r)).size;
      if (size > limits.maxFileBytes) {
        skipped.large.push(r);
        continue;
      }
      files++;
      bytes += size;
      if (files > limits.maxFiles) throw new Error(`repository has more than ${limits.maxFiles} files`);
      if (bytes > limits.maxTotalBytes) throw new Error(`repository is larger than ${Math.round(limits.maxTotalBytes / 1048576)} MiB`);
      fs.mkdirSync(path.join(dir, rel), { recursive: true });
      fs.copyFileSync(path.join(src, r), path.join(dir, r));
    }
  }
  gitInit(dir);
  return { dir, source: src, files, bytes, skipped };
}
