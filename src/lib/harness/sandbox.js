// Sandbox layer: workspace path confinement + isolated process execution.
//
// Isolation backends (chosen at runtime, reported honestly via sandboxStatus()):
//   docker          -> `docker run --network none --read-only --cap-drop ALL --memory --cpus --pids-limit`
//   process+netns   -> Linux user+network namespace (`unshare -rn`) + `prlimit` rlimits, no shell, scrubbed env
//   process         -> plain child process with rlimits where available. NO kernel network isolation.
//                      Network is blocked only by tool policy in this mode. Reported as degraded.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { redact } from "./util.js";

export const RUNS_ROOT = path.resolve(process.cwd(), ".aegis", "runs");
export const PYLIB = path.resolve(process.cwd(), ".aegis", "pylib");
const IS_WIN = process.platform === "win32";
export const PYTHON = process.env.AEGIS_PYTHON || (IS_WIN ? "python" : "python3");
const DOCKER_IMAGE = process.env.AEGIS_SANDBOX_IMAGE || "aegisrun-sandbox:latest";

export class SandboxError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// ---------- workspace confinement ----------

export function assertAuthorizedRoot(root) {
  const real = fs.realpathSync(root);
  const rr = fs.existsSync(RUNS_ROOT) ? fs.realpathSync(RUNS_ROOT) : RUNS_ROOT;
  if (!real.startsWith(rr + path.sep)) {
    throw new SandboxError("unauthorized_workspace", "workspace is outside the authorized runs root");
  }
  return real;
}

/** Resolve a user/model supplied relative path to an absolute path guaranteed to be inside `root`. */
export function resolveInWorkspace(root, rel, { allowHidden = false } = {}) {
  if (typeof rel !== "string" || rel.length === 0) throw new SandboxError("invalid_path", "path must be a non-empty string");
  if (rel.includes("\0")) throw new SandboxError("invalid_path", "path contains NUL byte");
  if (path.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel) || rel.startsWith("~") || rel.startsWith("\\\\")) {
    throw new SandboxError("path_traversal", "absolute paths are not permitted; use workspace-relative paths");
  }
  if (rel.split(/[\\/]/).includes("..")) throw new SandboxError("path_traversal", "'..' path segments are not permitted");
  const rootReal = fs.realpathSync(root);
  const abs = path.resolve(rootReal, rel);
  if (abs !== rootReal && !abs.startsWith(rootReal + path.sep)) {
    throw new SandboxError("path_traversal", "path escapes the authorized workspace");
  }
  // Symlink escape check on the deepest existing ancestor.
  let probe = abs;
  while (!fs.existsSync(probe) && probe !== rootReal) probe = path.dirname(probe);
  const real = fs.realpathSync(probe);
  if (real !== rootReal && !real.startsWith(rootReal + path.sep)) {
    throw new SandboxError("symlink_escape", "path resolves outside the workspace through a symlink");
  }
  const relNorm = path.relative(rootReal, abs).split(path.sep).join("/") || ".";
  if (!allowHidden) {
    const segs = relNorm.split("/");
    if (segs.includes(".git")) throw new SandboxError("protected_path", ".git is not accessible to tools");
    if (segs.some((s) => /^\.env/i.test(s) || /^id_(rsa|ed25519)/.test(s) || /\.(pem|key)$/i.test(s))) {
      throw new SandboxError("protected_path", "secret-bearing files are not accessible to tools");
    }
  }
  return { abs, rel: relNorm };
}

// ---------- backend detection ----------

let backendCache = null;
export function detectBackend(force = false) {
  if (backendCache && !force) return backendCache;
  const pref = process.env.AEGIS_SANDBOX || "auto";
  let info = { backend: "process", docker: false, netns: false, rlimits: false, networkIsolation: "none (policy only)" };
  if (pref !== "process" && !IS_WIN) {
    const d = spawnSync("docker", ["info"], { timeout: 4000, stdio: "ignore" });
    if (d.status === 0) {
      const img = spawnSync("docker", ["image", "inspect", DOCKER_IMAGE], { timeout: 4000, stdio: "ignore" });
      if (img.status === 0) info = { ...info, backend: "docker", docker: true, networkIsolation: "docker --network none" };
    }
  }
  if (process.platform === "linux") {
    const p = spawnSync("prlimit", ["--version"], { stdio: "ignore" });
    info.rlimits = p.status === 0;
    if (info.backend !== "docker") {
      const u = spawnSync("unshare", ["-rn", "true"], { stdio: "ignore", timeout: 3000 });
      if (u.status === 0) {
        info.netns = true;
        info.backend = "process+netns";
        info.networkIsolation = "linux network namespace (unshare -rn)";
      }
    }
  }
  backendCache = info;
  return info;
}

export function sandboxStatus() {
  const b = detectBackend();
  return {
    ...b,
    image: DOCKER_IMAGE,
    isolatedExecution: b.backend === "docker" || b.netns,
    note:
      b.backend === "docker"
        ? "Commands run in a Docker container with no network, read-only root FS, dropped capabilities, memory/CPU/PID limits."
        : b.netns
          ? "Docker unavailable: commands run as unprivileged child processes inside a Linux network namespace with rlimits. No container filesystem isolation."
          : "DEGRADED: neither Docker nor network namespaces available. Commands run as scrubbed child processes with tool-policy confinement only.",
  };
}

// ---------- python deps bootstrap (host-side, not model-controlled) ----------

let pyDepsPromise = null;
export function ensurePythonDeps() {
  if (fs.existsSync(path.join(PYLIB, "pytest"))) return Promise.resolve(true);
  if (!pyDepsPromise) {
    pyDepsPromise = new Promise((resolve) => {
      fs.mkdirSync(PYLIB, { recursive: true });
      const c = spawn(/*turbopackIgnore: true*/ PYTHON, ["-m", "pip", "install", "-q", "--target", PYLIB, "pytest", "pyflakes"], { stdio: "ignore" });
      c.on("error", () => resolve(false));
      c.on("close", (code) => resolve(code === 0));
    }).finally(() => {
      pyDepsPromise = null;
    });
  }
  return pyDepsPromise;
}

// ---------- execution ----------

function killTree(child) {
  try {
    if (IS_WIN) spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    else process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {}
  }
}

/**
 * Run argv (NO shell) inside the sandbox. argv[0] === "python" is mapped to the configured interpreter.
 * Returns a structured result; never throws for process failures.
 */
export async function runSandboxed({ argv, cwd, timeoutMs = 30000, maxOutput = 64 * 1024, network = false, memMb = 1024, cpuSec = 60 }) {
  const info = detectBackend();
  const root = assertAuthorizedRoot(cwd);
  const started = Date.now();
  let cmd;
  let args;
  let env;
  if (info.backend === "docker") {
    cmd = "docker";
    args = [
      "run", "--rm", "--network", network ? "bridge" : "none", "--memory", `${memMb}m`, "--cpus", "1", "--pids-limit", "128",
      "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--read-only", "--tmpfs", "/tmp:rw,size=64m",
      "-v", `${root}:/workspace:rw`, "-w", "/workspace", "-e", "PYTHONDONTWRITEBYTECODE=1", "-e", "PYTEST_ADDOPTS=-p no:cacheprovider",
      DOCKER_IMAGE, ...argv,
    ];
    env = { PATH: process.env.PATH || "" };
  } else {
    const wrap = [];
    if (info.netns && !network) wrap.push("unshare", "-rn");
    if (info.rlimits) {
      wrap.push("prlimit", `--as=${memMb * 2 * 1024 * 1024}`, `--cpu=${cpuSec}`, `--fsize=${50 * 1024 * 1024}`, `--nofile=256`, "--");
    }
    const real = argv[0] === "python" ? PYTHON : argv[0];
    const full = [...wrap, real, ...argv.slice(1)];
    cmd = full[0];
    args = full.slice(1);
    env = {
      PATH: process.env.PATH || "",
      HOME: root,
      LANG: "C.UTF-8",
      PYTHONDONTWRITEBYTECODE: "1",
      PYTHONUNBUFFERED: "1",
      PYTHONPATH: PYLIB,
      PYTEST_ADDOPTS: "-p no:cacheprovider",
      GIT_CONFIG_NOSYSTEM: "1",
    };
  }
  return new Promise((resolve) => {
    let out = "";
    let err = "";
    let size = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;
    let child;
    const finish = (exitCode, extra = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode,
        stdout: redact(out),
        stderr: redact(err),
        timedOut,
        truncated,
        durationMs: Date.now() - started,
        backend: info.backend,
        networkIsolated: !network && (info.backend === "docker" || info.netns),
        ...extra,
      });
    };
    try {
      child = spawn(/*turbopackIgnore: true*/ cmd, args, { cwd: root, env, shell: false, detached: !IS_WIN, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      return finish(127, { spawnError: String(e.message) });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    const collect = (which) => (d) => {
      if (truncated) return;
      const s = d.toString("utf8");
      size += s.length;
      if (size > maxOutput) {
        truncated = true;
        const room = Math.max(0, maxOutput - (size - s.length));
        if (which === "out") out += s.slice(0, room);
        else err += s.slice(0, room);
        killTree(child);
        return;
      }
      if (which === "out") out += s;
      else err += s;
    };
    child.stdout.on("data", collect("out"));
    child.stderr.on("data", collect("err"));
    child.on("error", (e) => finish(127, { spawnError: String(e.message) }));
    child.on("close", (code, signal) => finish(code ?? (signal ? 137 : 1), { signal }));
  });
}
