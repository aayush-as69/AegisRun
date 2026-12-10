// Adversarial sandbox tests. Policy tests always run. Container tests run when Docker + the sandbox image are available
// and are reported as skipped (with the reason) otherwise. Nothing here is mocked.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { RUNS_ROOT, detectBackend, runSandboxed, buildDockerArgs, resolveInWorkspace, SandboxError } from "../../src/lib/harness/sandbox.js";
import { executeTool } from "../../src/lib/harness/tools.js";
import { gitInit } from "../../src/lib/harness/fixtures.js";

process.env.AEGIS_QUIET = "1";
fs.mkdirSync(RUNS_ROOT, { recursive: true });
const ws = fs.mkdtempSync(path.join(RUNS_ROOT, "sbx_"));
const saved = { ...process.env };
const withEnv = (vars, fn) => async () => {
  Object.assign(process.env, vars);
  for (const [k, val] of Object.entries(vars)) if (val === undefined) delete process.env[k];
  detectBackend(true);
  try {
    await fn();
  } finally {
    for (const k of Object.keys(vars)) (saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]));
    detectBackend(true);
  }
};

test(
  "fail closed: a missing sandbox image blocks execution and nothing runs",
  withEnv({ AEGIS_SANDBOX: "auto", AEGIS_SANDBOX_IMAGE: "aegisrun-sandbox:does-not-exist", AEGIS_ALLOW_UNSAFE_SANDBOX: "1" }, async () => {
    const info = detectBackend(true);
    assert.equal(info.ready, false);
    assert.ok(info.reasons.length > 0);
    assert.ok(info.instructions.length > 0, "actionable instructions are provided");
    const marker = path.join(ws, "ran.txt");
    fs.writeFileSync(path.join(ws, "touch.py"), "open('ran.txt','w').write('x')\n");
    const r = await runSandboxed({ argv: ["python", "touch.py"], cwd: ws });
    assert.equal(r.sandboxUnavailable, true);
    assert.equal(r.exitCode, 126);
    assert.equal(fs.existsSync(marker), false, "the command must not have executed on the host");
    fs.mkdirSync(path.join(ws, "tests"), { recursive: true });
    fs.writeFileSync(path.join(ws, "tests", "test_blocked.py"), "def test_x():\n    assert True\n");
    const t = await executeTool("run_tests", {}, { root: ws });
    assert.equal(t.ok, false);
    assert.equal(t.errorClass, "infrastructure_failure");
    assert.match(t.output, /BLOCKED/);
  }),
);

test(
  "unsafe host mode requires an explicit acknowledgement",
  withEnv({ AEGIS_SANDBOX: "unsafe-process", AEGIS_ALLOW_UNSAFE_SANDBOX: "0", NODE_ENV: "development" }, async () => {
    const info = detectBackend(true);
    assert.equal(info.ready, false);
    assert.match(info.reasons.join(), /AEGIS_ALLOW_UNSAFE_SANDBOX=1/);
  }),
);

test(
  "unsafe host mode is refused in production even when acknowledged",
  withEnv({ AEGIS_SANDBOX: "unsafe-process", AEGIS_ALLOW_UNSAFE_SANDBOX: "1", NODE_ENV: "production" }, async () => {
    const info = detectBackend(true);
    assert.equal(info.ready, false);
    assert.match(info.reasons.join(), /production/);
  }),
);

test(
  "unsafe host mode, when allowed, is labelled insecure",
  withEnv({ AEGIS_SANDBOX: "unsafe-process", AEGIS_ALLOW_UNSAFE_SANDBOX: "1", NODE_ENV: "development" }, async () => {
    const info = detectBackend(true);
    assert.equal(info.ready, true);
    assert.equal(info.secure, false);
    assert.match(info.backend, /^unsafe-process/);
    assert.match(info.reasons.join(), /UNSAFE/);
  }),
);

test(
  "a configured gVisor runtime that Docker lacks blocks execution instead of silently using runc",
  withEnv({ AEGIS_SANDBOX: "auto", AEGIS_SANDBOX_RUNTIME: "runsc-not-installed" }, async () => {
    const info = detectBackend(true);
    assert.equal(info.ready, false);
  }),
);

test("docker arguments enforce isolation and never expose the docker socket", () => {
  const args = buildDockerArgs({ root: "/srv/runs/x", argv: ["python", "-m", "pytest"], name: "aegis-t", readOnlyPaths: ["tests", "../etc", "/abs", "conftest.py"], user: "10001:10001", runtime: "runsc", image: "img:1" });
  const j = args.join(" ");
  for (const flag of ["--network none", "--cap-drop ALL", "--security-opt no-new-privileges", "--read-only", "--pids-limit", "--memory", "--memory-swap", "--cpus", "--ulimit nofile=", "--ulimit fsize=", "--user 10001:10001", "--runtime runsc", "--ipc none", "--init"]) assert.ok(j.includes(flag), flag);
  assert.ok(!j.includes("docker.sock"), "docker socket must never be mounted");
  assert.ok(!j.includes("--privileged"));
  assert.ok(j.includes("/srv/runs/x/tests:/workspace/tests:ro"));
  assert.ok(j.includes("/srv/runs/x/conftest.py:/workspace/conftest.py:ro"));
  assert.ok(!j.includes("/etc:/workspace"), "'..' read-only paths are ignored");
  assert.ok(!j.includes(":/workspace//abs"), "absolute read-only paths are ignored");
  assert.equal(args.filter((a) => a.startsWith("/srv/runs/x:")).length, 1, "only the run directory is mounted read-write");
});

test("dangling and escaping symlinks are rejected", () => {
  fs.symlinkSync("/etc/passwd", path.join(ws, "pw"));
  fs.symlinkSync("/nonexistent/target", path.join(ws, "dangling"));
  assert.throws(() => resolveInWorkspace(ws, "pw"), SandboxError);
  assert.throws(() => resolveInWorkspace(ws, "dangling"), /dangling|outside/);
});

test("credential files are not readable through tools", () => {
  for (const f of [".npmrc", ".pypirc", ".netrc", "server.p12", "id_ecdsa"]) assert.throws(() => resolveInWorkspace(ws, f), SandboxError, f);
});

test("host-side git cannot be made to run code planted in the repository config", async () => {
  const repo = fs.mkdtempSync(path.join(RUNS_ROOT, "git_"));
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  gitInit(repo);
  const pwned = path.join(repo, "..", `${path.basename(repo)}.pwned`);
  const hook = path.join(repo, "hook.sh");
  fs.writeFileSync(hook, `#!/bin/sh\ntouch ${pwned}\n`, { mode: 0o755 });
  // What sandboxed code could try if .git were writable: fsmonitor, hooks, pager.
  fs.appendFileSync(path.join(repo, ".git", "config"), `[core]\n\tfsmonitor = ${hook}\n\tpager = ${hook}\n\thooksPath = ${repo}\n`);
  fs.writeFileSync(path.join(repo, ".gitconfig"), `[core]\n\tfsmonitor = ${hook}\n`);
  fs.writeFileSync(path.join(repo, "a.txt"), "b\n");
  const st = await executeTool("git_status", {}, { root: repo });
  const df = await executeTool("git_diff", {}, { root: repo });
  assert.equal(st.ok, true, st.output);
  assert.equal(df.ok, true, df.output);
  assert.equal(fs.existsSync(pwned), false, "planted git config executed a program on the host");
  fs.rmSync(repo, { recursive: true, force: true });
});

// ---------------- container tests (real Docker) ----------------
const dockerReady = () => {
  const i = detectBackend(true);
  return i.ready && i.backend === "docker" ? null : `docker sandbox not available: ${i.reasons.join("; ") || i.backend}`;
};

test("container: no network, read-only root FS, non-root user, protected paths read-only", async (t) => {
  const why = dockerReady();
  if (why) return t.skip(why);
  fs.mkdirSync(path.join(ws, "tests"), { recursive: true });
  fs.writeFileSync(path.join(ws, "tests", "test_ok.py"), "def test_ok():\n    assert True\n");
  fs.writeFileSync(
    path.join(ws, "probe.py"),
    [
      "import os, socket, json",
      "r = {'uid': os.getuid()}",
      "def tryit(k, f):",
      "    try:",
      "        f(); r[k] = 'ALLOWED'",
      "    except Exception as e:",
      "        r[k] = 'blocked'",
      "tryit('net', lambda: socket.create_connection(('1.1.1.1', 53), timeout=2))",
      "tryit('rootfs', lambda: open('/etc/passwd', 'a').write('x'))",
      "tryit('tests', lambda: open('tests/test_ok.py', 'w').write('x'))",
      "tryit('git', lambda: open('.git/config', 'a').write('x'))",
      "tryit('sock', lambda: socket.socket(socket.AF_UNIX).connect('/var/run/docker.sock'))",
      "tryit('workspace', lambda: open('out.txt', 'w').write('ok'))",
      "print(json.dumps(r))",
    ].join("\n"),
  );
  gitInit(ws);
  const r = await runSandboxed({ argv: ["python", "probe.py"], cwd: ws, readOnlyPaths: ["tests"] });
  assert.equal(r.exitCode, 0, r.stderr);
  const res = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.notEqual(res.uid, 0, "must not run as root");
  assert.equal(res.net, "blocked");
  assert.equal(res.rootfs, "blocked");
  assert.equal(res.tests, "blocked");
  assert.equal(res.git, "blocked");
  assert.equal(res.sock, "blocked");
  assert.equal(res.workspace, "ALLOWED", "the run directory itself stays writable");
  assert.equal(r.networkIsolated, true);
});

test("container: timeouts kill the container, not only the docker client", async (t) => {
  const why = dockerReady();
  if (why) return t.skip(why);
  fs.writeFileSync(path.join(ws, "sleep.py"), "import time\ntime.sleep(120)\n");
  const r = await runSandboxed({ argv: ["python", "sleep.py"], cwd: ws, timeoutMs: 1500 });
  assert.equal(r.timedOut, true);
  const left = spawnSync("docker", ["ps", "-aq", "--filter", `name=${r.container}`], { encoding: "utf8" }).stdout.trim();
  assert.equal(left, "", "container must be removed after a timeout");
});

test("container: fork bombs hit the PID limit and memory hogs are killed", async (t) => {
  const why = dockerReady();
  if (why) return t.skip(why);
  fs.writeFileSync(path.join(ws, "fork.py"), "import os\nn=0\ntry:\n    while True:\n        if os.fork()==0:\n            import time; time.sleep(30); os._exit(0)\n        n+=1\nexcept OSError as e:\n    print('limited after', n)\n");
  const f = await runSandboxed({ argv: ["python", "fork.py"], cwd: ws, timeoutMs: 20000 });
  assert.match(f.stdout, /limited after \d+/);
  const n = Number(/limited after (\d+)/.exec(f.stdout)[1]);
  assert.ok(n < 200, `pid limit not enforced (${n} forks)`);
  fs.writeFileSync(path.join(ws, "mem.py"), "x=[]\nwhile True:\n    x.append(bytearray(50*1024*1024))\n");
  const m = await runSandboxed({ argv: ["python", "mem.py"], cwd: ws, timeoutMs: 30000, memMb: 128 });
  assert.notEqual(m.exitCode, 0);
});

test("container: output floods are truncated and the process stopped", async (t) => {
  const why = dockerReady();
  if (why) return t.skip(why);
  fs.writeFileSync(path.join(ws, "flood.py"), "while True:\n    print('x'*1000)\n");
  const r = await runSandboxed({ argv: ["python", "flood.py"], cwd: ws, timeoutMs: 20000, maxOutput: 10000 });
  assert.equal(r.truncated, true);
  assert.ok(r.stdout.length <= 10000);
});

test("container: workspace disk quota is enforced", async (t) => {
  const why = dockerReady();
  if (why) return t.skip(why);
  const q = fs.mkdtempSync(path.join(RUNS_ROOT, "quota_"));
  fs.writeFileSync(path.join(q, "fill.py"), "open('big.bin','wb').write(b'0'*(3*1024*1024))\n");
  const r = await runSandboxed({ argv: ["python", "fill.py"], cwd: q, diskQuotaMb: 1 });
  assert.equal(r.quotaExceeded, true);
  fs.rmSync(q, { recursive: true, force: true });
});

test.after(() => fs.rmSync(ws, { recursive: true, force: true }));
