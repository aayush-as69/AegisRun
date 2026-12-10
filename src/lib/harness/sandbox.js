// Sandbox layer: workspace path confinement + isolated process execution.
//
// FAIL-CLOSED. Commands only run when a secure backend is available:
//   docker          -> container per command: --network none, read-only root FS, all capabilities dropped,
//                      no-new-privileges, non-root user, memory/CPU/PID/file-size/open-file limits, tmpfs /tmp,
//                      protected paths bind-mounted read-only, optional gVisor runtime (AEGIS_SANDBOX_RUNTIME=runsc).
//
// If Docker (or the requested runtime, or the sandbox image) is missing, execution is BLOCKED with an explanation and
// setup instructions. The only way to run on the host is the explicit development mode:
//   AEGIS_SANDBOX=unsafe-process + AEGIS_ALLOW_UNSAFE_SANDBOX=1   (refused when NODE_ENV=production)
// which runs scrubbed child processes (inside a Linux network namespace + rlimits when available). It is labelled
// UNSAFE everywhere it is reported, because a host process can read any file the server user can read.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { redact } from "./util.js";

// All harness state on disk lives under DATA_DIR. When workers run in a container and start sandbox containers on the
// host daemon, DATA_DIR must be the same absolute path on the host and in the worker (bind mounts use host paths).
export const DATA_DIR = path.resolve(process.env.AEGIS_DATA_DIR || path.join(process.cwd(), ".aegis"));
export const RUNS_ROOT = path.join(DATA_DIR, "runs");
export const PYLIB = path.join(DATA_DIR, "pylib");
const IS_WIN = process.platform === "win32";
export const PYTHON = process.env.AEGIS_PYTHON || (IS_WIN ? "python" : "python3");

export const SANDBOX_DEFAULTS = Object.freeze({
  memMb: 1024,
  cpus: 1,
  pids: 128,
  timeoutMs: 30000,
  maxOutput: 64 * 1024,
  maxFileBytes: 50 * 1024 * 1024,
  diskQuotaMb: 256,
  tmpfsMb: 256,
  nofile: 256,
});

const env = (k, d) => (process.env[k] === undefined || process.env[k] === "" ? d : process.env[k]);
const sandboxImage = () => env("AEGIS_SANDBOX_IMAGE", "aegisrun-sandbox:latest");
const sandboxRuntime = () => env("AEGIS_SANDBOX_RUNTIME", ""); // "" = docker default (runc). "runsc" = gVisor.
export const maxConcurrency = () => Math.max(1, Number(env("AEGIS_SANDBOX_MAX_CONCURRENCY", 4)) || 4);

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
  // Symlink escape check on the deepest existing ancestor, and on the target itself if it is a symlink.
  let probe = abs;
  while (!fs.existsSync(probe) && probe !== rootReal) probe = path.dirname(probe);
  const real = fs.realpathSync(probe);
  if (real !== rootReal && !real.startsWith(rootReal + path.sep)) {
    throw new SandboxError("symlink_escape", "path resolves outside the workspace through a symlink");
  }
  let lst = null;
  try {
    lst = fs.lstatSync(abs);
  } catch {
    /* does not exist yet: covered by the ancestor check above */
  }
  if (lst?.isSymbolicLink()) {
    let t;
    try {
      t = fs.realpathSync(abs);
    } catch {
      // Dangling link: writing through it would create a file wherever it points.
      throw new SandboxError("symlink_escape", "path is a dangling symlink whose target cannot be verified");
    }
    if (t !== rootReal && !t.startsWith(rootReal + path.sep)) throw new SandboxError("symlink_escape", "path is a symlink that points outside the workspace");
  }
  const relNorm = path.relative(rootReal, abs).split(path.sep).join("/") || ".";
  if (!allowHidden) {
    const segs = relNorm.split("/");
    if (segs.includes(".git")) throw new SandboxError("protected_path", ".git is not accessible to tools");
    if (segs.some((s) => /^\.env/i.test(s) || /^id_(rsa|ed25519|ecdsa|dsa)/.test(s) || /\.(pem|key|p12|pfx)$/i.test(s) || /^\.(npmrc|pypirc|netrc|git-credentials)$/i.test(s))) {
      throw new SandboxError("protected_path", "secret-bearing files are not accessible to tools");
    }
  }
  return { abs, rel: relNorm };
}

// ---------- backend detection (fail-closed) ----------

const DETECT_TTL_MS = 30_000;
let backendCache = null;

function probeDocker() {
  const out = { available: false, imagePresent: false, rootless: false, runtimes: [], error: null };
  if (IS_WIN && env("AEGIS_SANDBOX_DOCKER_ON_WINDOWS", "1") !== "1") return { ...out, error: "docker on Windows disabled" };
  const info = spawnSync("docker", ["info", "--format", "{{json .}}"], { timeout: 6000, encoding: "utf8" });
  if (info.error || info.status !== 0) {
    out.error = info.error?.code === "ENOENT" ? "docker CLI not found on PATH" : `docker daemon not reachable: ${(info.stderr || info.error?.message || "").trim().split("\n")[0]}`;
    return out;
  }
  out.available = true;
  try {
    const j = JSON.parse(info.stdout);
    out.rootless = JSON.stringify(j.SecurityOptions || []).includes("rootless");
    out.runtimes = Object.keys(j.Runtimes || {});
    out.serverVersion = j.ServerVersion;
  } catch {
    /* older CLIs: fields stay at defaults */
  }
  const img = spawnSync("docker", ["image", "inspect", sandboxImage()], { timeout: 6000, stdio: "ignore" });
  out.imagePresent = img.status === 0;
  return out;
}

function probeHostIsolation() {
  if (process.platform !== "linux") return { netns: false, rlimits: false };
  const p = spawnSync("prlimit", ["--version"], { stdio: "ignore" });
  const u = spawnSync("unshare", ["-rn", "true"], { stdio: "ignore", timeout: 3000 });
  return { netns: u.status === 0, rlimits: p.status === 0 };
}

/**
 * Decide which backend (if any) may execute commands.
 * Returns { ready, secure, backend, reasons[], instructions[], ... }. ready=false means NOTHING may run.
 */
export function detectBackend(force = false) {
  if (backendCache && !force && Date.now() - backendCache.at < DETECT_TTL_MS) return backendCache.info;
  const pref = String(env("AEGIS_SANDBOX", "auto")).toLowerCase();
  const wantUnsafe = pref === "unsafe-process" || pref === "process";
  const allowUnsafe = env("AEGIS_ALLOW_UNSAFE_SANDBOX", "0") === "1";
  const production = process.env.NODE_ENV === "production";
  const runtime = sandboxRuntime();
  const reasons = [];
  const instructions = [];
  let info;

  if (!wantUnsafe) {
    const d = probeDocker();
    if (!d.available) reasons.push(d.error);
    else if (!d.imagePresent) {
      reasons.push(`sandbox image '${sandboxImage()}' is not present`);
      instructions.push(`Build it: docker build -t ${sandboxImage()} -f infrastructure/docker/sandbox.Dockerfile .`);
    } else if (runtime && !d.runtimes.includes(runtime)) {
      reasons.push(`AEGIS_SANDBOX_RUNTIME=${runtime} is configured but Docker does not have that runtime (available: ${d.runtimes.join(", ") || "unknown"})`);
      instructions.push("Install gVisor (https://gvisor.dev/docs/user_guide/install/) and register runsc with Docker, or unset AEGIS_SANDBOX_RUNTIME.");
    }
    if (d.available && d.imagePresent && (!runtime || d.runtimes.includes(runtime))) {
      info = {
        ready: true, secure: true, backend: "docker", runtime: runtime || "runc", rootless: d.rootless, image: sandboxImage(),
        networkIsolation: "docker --network none", filesystemIsolation: "container: read-only root, workspace bind mount, protected paths read-only",
        reasons: [], instructions: [],
      };
    } else if (!d.available) {
      instructions.push("Install Docker Engine (Linux) or Docker Desktop (Windows/macOS) and make sure `docker info` works for the user running AegisRun.");
      instructions.push(`Then build the sandbox image: docker build -t ${sandboxImage()} -f infrastructure/docker/sandbox.Dockerfile .`);
    }
  }

  if (!info) {
    if (wantUnsafe && allowUnsafe && !production) {
      const h = probeHostIsolation();
      info = {
        ready: true, secure: false, backend: h.netns ? "unsafe-process+netns" : "unsafe-process", netns: h.netns, rlimits: h.rlimits,
        networkIsolation: h.netns ? "linux network namespace (unshare -rn)" : "none (tool policy only)",
        filesystemIsolation: "NONE: host process; path confinement is enforced by tool policy only",
        reasons: ["UNSAFE development sandbox explicitly enabled (AEGIS_SANDBOX=unsafe-process, AEGIS_ALLOW_UNSAFE_SANDBOX=1). Do not run untrusted workloads."],
        instructions: [],
      };
    } else {
      if (wantUnsafe && production) reasons.push("the unsafe process sandbox is refused when NODE_ENV=production");
      else if (wantUnsafe && !allowUnsafe) reasons.push("AEGIS_SANDBOX=unsafe-process requires AEGIS_ALLOW_UNSAFE_SANDBOX=1 as an explicit acknowledgement");
      if (!wantUnsafe) instructions.push("For local development only, you may set AEGIS_SANDBOX=unsafe-process and AEGIS_ALLOW_UNSAFE_SANDBOX=1 (NOT for untrusted code; refused in production).");
      info = { ready: false, secure: false, backend: "none", networkIsolation: "n/a", filesystemIsolation: "n/a", reasons: reasons.filter(Boolean), instructions };
    }
  }
  info.maxConcurrency = maxConcurrency();
  backendCache = { at: Date.now(), info };
  return info;
}

export function sandboxStatus() {
  const b = detectBackend();
  return {
    ...b,
    isolatedExecution: b.ready && b.secure,
    note: !b.ready
      ? `BLOCKED: no secure sandbox is available. ${b.reasons.join("; ")}`
      : b.secure
        ? `Commands run in a ${b.runtime === "runsc" ? "gVisor" : "Docker"} container${b.rootless ? " (rootless daemon)" : ""}: no network, read-only root FS, all capabilities dropped, non-root user, memory/CPU/PID/file-size limits.`
        : "UNSAFE development sandbox: commands run as host child processes. Not suitable for untrusted workloads.",
  };
}

/** Same shape the orchestrator records in the audit trail when execution must be blocked. */
export function sandboxUnavailableError(info = detectBackend()) {
  const e = new SandboxError("sandbox_unavailable", `secure sandbox unavailable: ${info.reasons.join("; ") || "unknown reason"}`);
  e.instructions = info.instructions;
  return e;
}

// ---------- python deps bootstrap (host-side, only for the unsafe dev backend) ----------

let pyDepsPromise = null;
export function ensurePythonDeps() {
  if (detectBackend().backend === "docker") return Promise.resolve(true); // the image ships pytest + pyflakes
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

// ---------- concurrency limit ----------

const sem = (globalThis.__aegisSandboxSem ??= { active: 0, waiters: [] });
async function acquire() {
  if (sem.active < maxConcurrency()) {
    sem.active++;
    return;
  }
  await new Promise((r) => sem.waiters.push(r));
  sem.active++;
}
function release() {
  sem.active = Math.max(0, sem.active - 1);
  const w = sem.waiters.shift();
  if (w) w();
}
export const sandboxLoad = () => ({ active: sem.active, waiting: sem.waiters.length, max: maxConcurrency() });

// Toolchain settings for offline, cache-in-/tmp operation inside the sandbox.
export const TOOLCHAIN_ENV = Object.freeze([
  ["CI", "1"],
  ["npm_config_cache", "/tmp/.npm"],
  ["npm_config_update_notifier", "false"],
  ["npm_config_fund", "false"],
  ["npm_config_audit", "false"],
  ["GOCACHE", "/tmp/gocache"],
  ["GOPATH", "/tmp/go"],
  ["GOTOOLCHAIN", "local"],
  ["GOPROXY", "off"],
  ["GOFLAGS", "-mod=readonly"],
  ["CARGO_HOME", "/tmp/cargo"],
  ["CARGO_NET_OFFLINE", "true"],
]);

// ---------- docker argument builder (pure; unit-tested) ----------

export function containerUser() {
  if (env("AEGIS_SANDBOX_USER", "")) return env("AEGIS_SANDBOX_USER", "");
  const uid = typeof process.getuid === "function" ? process.getuid() : 10001;
  const gid = typeof process.getgid === "function" ? process.getgid() : 10001;
  // Never run the container as root. If the server itself runs as root, use the image's unprivileged user.
  return uid === 0 ? "10001:10001" : `${uid}:${gid}`;
}

export function buildDockerArgs({ root, argv, name, network = false, memMb, cpus, pids, maxFileBytes, tmpfsMb, nofile, readOnlyPaths = [], runtime = sandboxRuntime(), image = sandboxImage(), user = containerUser() }) {
  const o = { ...SANDBOX_DEFAULTS, ...Object.fromEntries(Object.entries({ memMb, cpus, pids, maxFileBytes, tmpfsMb, nofile }).filter(([, v]) => v !== undefined)) };
  const args = ["run", "--rm", "--name", name, "--init"];
  if (runtime) args.push("--runtime", runtime);
  args.push(
    "--network", network ? "bridge" : "none",
    "--user", user,
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    "--read-only",
    "--ipc", "none",
    "--memory", `${o.memMb}m`, "--memory-swap", `${o.memMb}m`,
    "--cpus", String(o.cpus),
    "--pids-limit", String(o.pids),
    "--ulimit", `nofile=${o.nofile}:${o.nofile}`,
    "--ulimit", `fsize=${o.maxFileBytes}:${o.maxFileBytes}`,
    // /tmp is executable on purpose: `go test` and similar toolchains build and run test binaries there. The workspace
    // is writable and executable anyway, so noexec on /tmp would not add a real boundary.
    "--tmpfs", `/tmp:rw,exec,nosuid,nodev,mode=1777,size=${o.tmpfsMb}m`,
    "-v", `${root}:/workspace:rw`,
  );
  for (const rel of readOnlyPaths) {
    if (typeof rel !== "string" || !rel || rel.includes("..") || path.isAbsolute(rel)) continue;
    args.push("-v", `${path.join(root, rel)}:/workspace/${rel.split(path.sep).join("/")}:ro`);
  }
  args.push(
    "-w", "/workspace",
    "-e", "HOME=/tmp", "-e", "PYTHONDONTWRITEBYTECODE=1", "-e", "PYTHONUNBUFFERED=1", "-e", "PYTEST_ADDOPTS=-p no:cacheprovider",
    ...TOOLCHAIN_ENV.flatMap(([k, v]) => ["-e", `${k}=${v}`]),
    image, ...argv,
  );
  return args;
}

/**
 * When the server runs as root the container still runs as uid 10001, so the run directory must belong to that uid.
 * (When the server runs as a normal user, the container runs as that same uid and nothing needs to change.)
 */
export function handOverWorkspace(root) {
  if (typeof process.getuid !== "function" || process.getuid() !== 0) return;
  const [uid, gid] = containerUser().split(":").map(Number);
  if (!uid) return;
  const stack = [root];
  while (stack.length) {
    const d = stack.pop();
    try {
      fs.lchownSync(d, uid, gid);
    } catch {}
    let entries = [];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {}
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory() && !e.isSymbolicLink()) stack.push(p);
      else {
        try {
          fs.lchownSync(p, uid, gid);
        } catch {}
      }
    }
  }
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

/** Killing the docker CLI does not stop the container; remove it by name. */
function killContainer(name) {
  spawnSync("docker", ["rm", "-f", name], { stdio: "ignore", timeout: 15000 });
}

export function dirSizeBytes(dir, cap = Infinity) {
  let total = 0;
  const stack = [dir];
  while (stack.length && total <= cap) {
    const d = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) stack.push(p);
      else {
        try {
          total += fs.statSync(p).size;
        } catch {}
      }
    }
  }
  return total;
}

/**
 * Run argv (NO shell) inside the sandbox. argv[0] === "python" is mapped to the configured interpreter.
 * Returns a structured result; never throws for process failures. Returns sandboxUnavailable=true (and runs NOTHING)
 * when no permitted backend exists.
 */
export async function runSandboxed({ argv, cwd, timeoutMs = SANDBOX_DEFAULTS.timeoutMs, maxOutput = SANDBOX_DEFAULTS.maxOutput, network = false, memMb = SANDBOX_DEFAULTS.memMb, cpuSec = 60, diskQuotaMb = Number(env("AEGIS_SANDBOX_DISK_QUOTA_MB", SANDBOX_DEFAULTS.diskQuotaMb)), readOnlyPaths = [] }) {
  const root = assertAuthorizedRoot(cwd); // always first: an unauthorized workspace is an error, never a skip
  const info = detectBackend();
  const started = Date.now();
  const base = { stdout: "", stderr: "", timedOut: false, truncated: false, backend: info.backend, secure: info.secure, networkIsolated: false };
  if (!info.ready) {
    return { ...base, exitCode: 126, durationMs: 0, sandboxUnavailable: true, spawnError: `secure sandbox unavailable: ${info.reasons.join("; ")}`, instructions: info.instructions };
  }
  if (network && info.backend !== "docker") {
    return { ...base, exitCode: 126, durationMs: 0, spawnError: "network access inside the sandbox requires the docker backend" };
  }
  if (!Array.isArray(argv) || !argv.length || argv.some((a) => typeof a !== "string" || a.includes("\0"))) {
    return { ...base, exitCode: 126, durationMs: 0, spawnError: "argv must be a non-empty array of strings" };
  }
  const quotaBytes = diskQuotaMb * 1024 * 1024;
  const before = dirSizeBytes(root, quotaBytes * 2);

  let cmd;
  let args;
  let childEnv;
  let containerName = null;
  if (info.backend === "docker") {
    handOverWorkspace(root);
    containerName = `aegis-${crypto.randomBytes(6).toString("hex")}`;
    cmd = "docker";
    // .git is always read-only inside the container: host-side git reads it, so sandboxed code must not be able to
    // plant hooks, filters or config there.
    const ro = [...new Set([...(fs.existsSync(path.join(root, ".git")) ? [".git"] : []), ...readOnlyPaths])];
    args = buildDockerArgs({ root, argv, name: containerName, network, memMb, readOnlyPaths: ro });
    childEnv = { PATH: process.env.PATH || "", ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}) };
  } else {
    const wrap = [];
    if (info.netns && !network) wrap.push("unshare", "-rn");
    if (info.rlimits) {
      wrap.push("prlimit", `--as=${memMb * 2 * 1024 * 1024}`, `--cpu=${cpuSec}`, `--fsize=${SANDBOX_DEFAULTS.maxFileBytes}`, `--nofile=${SANDBOX_DEFAULTS.nofile}`, `--nproc=${SANDBOX_DEFAULTS.pids * 4}`, "--");
    }
    const real = argv[0] === "python" ? PYTHON : argv[0];
    const full = [...wrap, real, ...argv.slice(1)];
    cmd = full[0];
    args = full.slice(1);
    childEnv = {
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

  await acquire();
  try {
    const res = await new Promise((resolve) => {
      let out = "";
      let err = "";
      let size = 0;
      let truncated = false;
      let timedOut = false;
      let settled = false;
      let child;
      let timer;
      const finish = (exitCode, extra = {}) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          ...base,
          exitCode,
          stdout: redact(out),
          stderr: redact(err),
          timedOut,
          truncated,
          durationMs: Date.now() - started,
          networkIsolated: !network && (info.backend === "docker" || Boolean(info.netns)),
          ...(containerName ? { container: containerName } : {}),
          ...extra,
        });
      };
      const stop = () => {
        if (containerName) killContainer(containerName);
        if (child) killTree(child);
      };
      try {
        child = spawn(/*turbopackIgnore: true*/ cmd, args, { cwd: root, env: childEnv, shell: false, detached: !IS_WIN, stdio: ["ignore", "pipe", "pipe"] });
      } catch (e) {
        return finish(127, { spawnError: String(e.message) });
      }
      timer = setTimeout(() => {
        timedOut = true;
        stop();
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
          stop();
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
    // Docker reports an OOM-killed container as exit 137.
    if (containerName && res.exitCode === 137 && !res.timedOut && !res.truncated) res.resourceExceeded = "memory_or_pids";
    const after = dirSizeBytes(root, quotaBytes * 2);
    if (after > quotaBytes && after > before) {
      res.quotaExceeded = true;
      res.exitCode = res.exitCode || 1;
      res.stderr = `${res.stderr}\n[sandbox] workspace disk quota exceeded: ${(after / 1048576).toFixed(1)} MiB > ${diskQuotaMb} MiB`.trim();
    }
    return res;
  } finally {
    release();
  }
}
