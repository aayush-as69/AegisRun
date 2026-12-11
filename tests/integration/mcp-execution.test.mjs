// MCP tools inside real executions: per-execution enablement, policy/approval, untrusted output, and reconciliation
// before a non-idempotent external action is retried.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const cfgFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aegmcp-")), "mcp.json");
const server = path.resolve("tests/fixtures/mcp/test-server.mjs");
fs.writeFileSync(cfgFile, JSON.stringify({ servers: {
  t: { command: ["node", server], isolation: "host", allowTools: ["add", "echo"], tools: { add: { risk: "LOW", sideEffect: "none", idempotent: true } }, timeoutMs: 5000 },
  other: { command: ["node", server], isolation: "host", allowTools: ["add"], tools: { add: { risk: "LOW", sideEffect: "none", idempotent: true } }, timeoutMs: 5000 },
} }));
process.env.AEGIS_MCP_CONFIG = cfgFile;
process.env.AEGIS_QUIET = "1";

const o = await import("../../src/lib/harness/orchestrator.js");
const { detectBackend } = await import("../../src/lib/harness/sandbox.js");
const { pool, approveAll } = await import("./helpers.mjs");
const SKIP = detectBackend(true).ready ? false : "no sandbox available";

const run = async (input) => {
  const id = await o.createExecution({ task: "Inspect this repository and fix the failing tests.", workspace: "demo-repo", mode: "autonomous", profile: "standard", provider: "mock", approvalTimeoutMs: 30000, backoffBaseMs: 10, ...input });
  const approver = setInterval(() => approveAll(id, o.decideApproval).catch(() => {}), 150);
  try {
    await o.driveExecution(id);
  } finally {
    clearInterval(approver);
  }
  return id;
};
const evs = async (id, type) => (await pool.query("select payload from events where execution_id=$1 and type=$2 order by seq", [id, type])).rows.map((r) => r.payload);

test("enabled MCP server: allowlisted tools run under policy, results are untrusted, retries need reconciliation", { skip: SKIP }, async () => {
  const id = await run({
    mcpServers: ["t"],
    adapterOptions: { script: [
      { tool: "mcp__t__add", args: { a: 2, b: 3 } },
      { tool: "mcp__t__echo", args: { text: "hello" } },
      { tool: "mcp__t__echo", args: { text: "hello" } },
      { tool: "mcp__other__add", args: { a: 1, b: 1 } },
      { tool: "mcp__t__add", args: { a: "two", b: 3 } },
    ] },
  });
  const enabled = (await evs(id, "mcp.enabled"))[0];
  assert.deepEqual(enabled.servers.map((s) => s.name), ["t"]);
  const finished = await evs(id, "tool.finished");
  const add = finished.find((f) => f.tool === "mcp__t__add");
  assert.ok(add, "LOW-risk MCP tool ran without approval");
  assert.match(add.output, /untrusted_external_content source="mcp:t\/add"/);
  const appr = (await pool.query("select tool, reason, status from approvals where execution_id=$1 and tool='mcp__t__echo' order by created_at", [id])).rows;
  assert.equal(appr.length, 2, "HIGH-risk external tool needed approval each time");
  assert.match(appr[1].reason, /non-idempotent external action already attempted .*succeeded.*Reconcile/);
  assert.equal((await evs(id, "tool.reconciliation_required")).length, 1);
  const blocked = await evs(id, "tool.blocked");
  assert.ok(blocked.some((b) => b.tool === "mcp__other__add" && /not enabled for this execution/.test(b.reason)));
  assert.ok(blocked.some((b) => b.tool === "mcp__t__add" && /invalid arguments/.test(b.reason)), "server-declared input schema is enforced");
  const started = await evs(id, "tool.started");
  assert.ok(started.filter((s) => s.tool.startsWith("mcp__")).every((s) => s.toolSource === "mcp" && s.toolVersion === "1.2.3" && s.actionHash));
});

test("without opt-in, MCP tools are neither offered nor callable", { skip: SKIP }, async () => {
  const id = await run({ adapterOptions: { script: [{ tool: "mcp__t__add", args: { a: 1, b: 2 } }] } });
  const blocked = await evs(id, "tool.blocked");
  assert.ok(blocked.some((b) => b.tool === "mcp__t__add" && /not enabled for this execution/.test(b.reason)));
  assert.equal((await evs(id, "mcp.enabled")).length, 0);
});

test("unknown MCP servers are rejected when the execution is created", async () => {
  await assert.rejects(() => o.createExecution({ task: "Inspect this repository.", workspace: "demo-repo", provider: "mock", mcpServers: ["nope"] }), /MCP server\(s\) not registered: nope/);
});

test.after(async () => {
  await globalThis.__aegisMcp?.closeAll();
  await pool.end();
});
