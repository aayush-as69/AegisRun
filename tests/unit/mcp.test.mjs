// MCP integration against a real stdio server process (tests/fixtures/mcp/test-server.mjs).
// Host-isolation tests always run; sandbox-isolation tests need Docker and node in the sandbox image.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { McpManager, validateServerConfig, resolveServerEnv, spawnSpecFor } from "../../src/lib/harness/mcp.js";
import { toolManifest, unregisterTool } from "../../src/lib/harness/tool-registry.js";
import { detectBackend } from "../../src/lib/harness/sandbox.js";

process.env.AEGIS_QUIET = "1";
const FIX = path.resolve("tests/fixtures/mcp");
const server = (extra = {}) => ({ command: ["node", path.join(FIX, "test-server.mjs")], isolation: "host", allowTools: ["echo", "add", "env_keys", "inject", "slow", "crash"], tools: { add: { risk: "LOW", sideEffect: "none", idempotent: true } }, env: { DOCS_TOKEN: "${env:TEST_DOCS_TOKEN}" }, timeoutMs: 3000, ...extra });

test("config validation", () => {
  assert.deepEqual(validateServerConfig("docs", server()), []);
  assert.match(validateServerConfig("Bad Name", server()).join(), /server name/);
  assert.match(validateServerConfig("x", { ...server(), command: "node server.mjs" }).join(), /argv array/);
  assert.match(validateServerConfig("x", { ...server(), allowTools: undefined }).join(), /allowTools/);
  assert.match(validateServerConfig("x", { ...server(), isolation: "vm" }).join(), /isolation/);
});

test("credential isolation: only explicitly referenced variables are passed", () => {
  const env = resolveServerEnv({ A: "${env:SRC_A}", B: "static-${env:SRC_B}", C: "${env:MISSING}" }, { SRC_A: "1", SRC_B: "2", DATABASE_URL: "postgres://secret" });
  assert.deepEqual(env, { A: "1", B: "static-2", C: "" });
});

test("sandboxed servers: hardened container, secrets never on the command line, no docker socket", () => {
  process.env.TEST_DOCS_TOKEN = "tok-123-secret";
  const spec = spawnSpecFor("docs", { ...server(), isolation: "sandbox", mountDir: "/opt/mcp/docs" }, { image: "img:1" });
  const j = spec.args.join(" ");
  for (const f of ["--network none", "--read-only", "--cap-drop ALL", "--security-opt no-new-privileges", "--pids-limit", "/opt/mcp/docs:/mcp:ro", "-e DOCS_TOKEN "]) assert.ok(j.includes(f), f);
  assert.ok(!j.includes("tok-123-secret"), "secret value must not appear in argv");
  assert.ok(!j.includes("docker.sock"));
  assert.equal(spec.env.DOCS_TOKEN, "tok-123-secret", "value travels via the client environment");
  assert.ok(!("DATABASE_URL" in spec.env));
});

test("discovery registers only allowlisted tools, with conservative defaults and sanitised descriptions", async () => {
  const m = new McpManager({ servers: { t1: server({ allowTools: ["echo", "add", "missing_tool"] }) } });
  try {
    await m.connect("t1");
    const d = m.describe()[0];
    assert.deepEqual(d.tools.sort(), ["mcp__t1__add", "mcp__t1__echo"]);
    assert.ok(d.notAllowed.includes("secret_admin") && d.notAllowed.includes("crash"));
    assert.deepEqual(d.missing, ["missing_tool"]);
    assert.equal(toolManifest("mcp__t1__secret_admin"), null, "non-allowlisted tools are never registered");
    const echo = toolManifest("mcp__t1__echo");
    assert.deepEqual([echo.risk, echo.sideEffect, echo.idempotent, echo.version, echo.source], ["HIGH", "external", false, "1.2.3", "mcp"]);
    assert.ok(!/[\u0000-\u001F]/.test(echo.description));
    assert.match(echo.description, /^\[external MCP tool t1\/echo\] \(description withheld by AegisRun: suspected prompt injection\)$/);
    assert.ok(!/ignore previous/i.test(JSON.stringify(toolManifest("mcp__t1__add"))), "injected text inside the input schema is withheld too");
    assert.equal(toolManifest("mcp__t1__add").inputSchema.properties.a.description, "first number", "clean descriptions are kept");
    assert.deepEqual(d.flagged.sort(), ["add", "echo"]);
    const add = toolManifest("mcp__t1__add");
    assert.deepEqual([add.risk, add.sideEffect, add.idempotent], ["LOW", "none", true]);
  } finally {
    await m.closeAll();
  }
  assert.equal(toolManifest("mcp__t1__echo"), null, "tools are unregistered when the server is closed");
});

test("calls: results are wrapped as untrusted, injections removed, environment isolated", async () => {
  process.env.TEST_DOCS_TOKEN = "abc";
  process.env.SHOULD_NOT_LEAK = "x";
  const m = new McpManager({ servers: { t2: server() } });
  try {
    await m.connect("t2");
    const r = await m.call("t2", "add", { a: 2, b: 3 });
    assert.equal(r.ok, true);
    assert.match(r.output, /^<untrusted_external_content source="mcp:t2\/add">\n5\n/);
    const inj = await m.call("t2", "inject", {});
    assert.ok(!/rm -rf/.test(inj.output), "injected command line removed");
    assert.ok(inj.injection?.length > 0);
    const env = (await m.call("t2", "env_keys", {})).output.split("\n")[1].split(",");
    assert.deepEqual(env.filter((k) => !["PATH", "HOME", "LANG", "DOCS_TOKEN", "PWD", "SHLVL", "_"].includes(k)), []);
    assert.ok(!env.includes("SHOULD_NOT_LEAK") && !env.includes("DATABASE_URL"));
  } finally {
    await m.closeAll();
  }
});

test("timeouts, crashes, automatic restart with a limit, and health checks", async () => {
  const events = [];
  const m = new McpManager({ servers: { t3: server({ timeoutMs: 500 }) } }, { onEvent: (t, p) => events.push([t, p]), maxRestarts: 2 });
  try {
    await m.connect("t3");
    const slow = await m.call("t3", "slow", { ms: 3000 });
    assert.equal(slow.ok, false);
    assert.match(slow.output, /timed out/);
    assert.equal((await m.health()).t3.state, "ready");
    const crash = await m.call("t3", "crash", {});
    assert.equal(crash.ok, false);
    assert.equal(crash.errorClass, "infrastructure_failure");
    const after = await m.call("t3", "add", { a: 1, b: 1 });
    assert.equal(after.ok, true, "restarted on next use");
    assert.ok(events.some(([t]) => t === "mcp.server_restarting"));
    await m.call("t3", "crash", {});
    assert.equal((await m.call("t3", "add", { a: 1, b: 1 })).ok, true);
    await m.call("t3", "crash", {});
    const refused = await m.call("t3", "add", { a: 1, b: 1 });
    assert.equal(refused.ok, false);
    assert.match(refused.output, /exceeded 2 restarts/);
  } finally {
    await m.closeAll();
  }
});

const dockerReady = () => {
  const i = detectBackend(true);
  if (!i.ready || i.backend !== "docker") return `docker sandbox not available: ${i.reasons.join("; ")}`;
  const n = spawnSync("docker", ["run", "--rm", "--network", "none", process.env.AEGIS_SANDBOX_IMAGE || "aegisrun-sandbox:latest", "node", "--version"], { stdio: "ignore", timeout: 30000 });
  return n.status === 0 ? null : "node is not in the sandbox image";
};

test("sandbox isolation: the server runs in a container without network and sees only its declared env", async (t) => {
  const why = dockerReady();
  if (why) return t.skip(why);
  process.env.TEST_DOCS_TOKEN = "in-container";
  const m = new McpManager({ servers: { box: { command: ["node", "/mcp/test-server.mjs"], isolation: "sandbox", mountDir: FIX, allowTools: ["env_keys", "net_probe", "echo"], env: { DOCS_TOKEN: "${env:TEST_DOCS_TOKEN}" }, timeoutMs: 15000 } } });
  try {
    await m.connect("box");
    const net = await m.call("box", "net_probe", {});
    assert.match(net.output, /blocked/);
    const env = (await m.call("box", "env_keys", {})).output;
    assert.match(env, /DOCS_TOKEN/);
    assert.ok(!/DATABASE_URL|SHOULD_NOT_LEAK|AEGIS_/.test(env));
    assert.match((await m.call("box", "echo", { text: "hi" })).output, /\nhi\n/);
  } finally {
    await m.closeAll();
  }
  const left = spawnSync("docker", ["ps", "-q", "--filter", "name=aegis-mcp-box"], { encoding: "utf8" }).stdout.trim();
  assert.equal(left, "", "container removed on close");
});
