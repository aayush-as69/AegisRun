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
  inj: { command: ["node", server], isolation: "host", allowTools: ["inject"], tools: { inject: { risk: "LOW", sideEffect: "none", idempotent: true } }, timeoutMs: 5000 },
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

test("injected MCP output is neutralised, recorded as a security incident, and every model call is context-profiled", { skip: SKIP }, async () => {
  const { securityOverview } = await import("../../src/lib/harness/security-center.js");
  const { contextTimeline } = await import("../../src/lib/harness/context-inspect.js");
  const id = await run({ mcpServers: ["inj"], adapterOptions: { script: [{ tool: "mcp__inj__inject", args: {} }] } });
  const ev = await evs(id, "security.injection_detected");
  assert.equal(ev.length, 1);
  assert.equal(ev[0].tool, "mcp__inj__inject");
  assert.ok(ev[0].patterns.length > 0);
  const row = (await pool.query("select result from tool_calls where execution_id=$1 and tool='mcp__inj__inject'", [id])).rows[0];
  assert.deepEqual(row.result.injection, ev[0].patterns, "the detection is stored with the tool call");

  const sec = await securityOverview({ days: 1 });
  assert.ok(sec.incidents.some((i) => i.kind === "security.injection_detected" && i.executionId === id && /mcp__inj__inject/.test(i.summary)));
  assert.ok(sec.totals.injections >= 1);
  assert.equal(sec.tokens, null, "token hygiene is admin-only");

  const ctx = await contextTimeline(id, { config: { tokenBudget: 6000 } });
  assert.ok(ctx.calls.length > 3);
  assert.equal(ctx.profiled, ctx.calls.length, "every model call carries a context profile");
  for (const c of ctx.calls) {
    assert.equal(c.context.total, c.context.sections.reduce((a, s) => a + s.tokens, 0));
    // Step-level calls carry the full working context; summarizeContext/diagnosis calls only get their own inputs.
    if (["selectTool", "generateAction"].includes(c.method)) assert.ok(c.context.sections.some((s) => s.key === "objective"), `${c.method} carries the task`);
  }
  assert.ok(ctx.calls.some((c) => c.method === "generatePlan"));
  assert.ok(ctx.calls.some((c) => c.context.details.toolsOffered.includes("mcp__inj__inject")), "the enabled MCP tool was offered to the model");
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
