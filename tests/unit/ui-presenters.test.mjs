// Presenter + event description tests (pure functions, no database needed).
import test from "node:test";
import assert from "node:assert/strict";
import { publicApproval, publicExecution, publicStep, publicToolCall, publicVerification, publicEvent, buildPlan, chainView } from "../../src/lib/harness/present.js";
import { describeEvent } from "../../src/lib/describe.js";

const t0 = new Date("2026-01-01T00:00:00Z");

test("publicExecution maps rows to UI shape without leaking run directories", () => {
  const e = publicExecution({
    id: "exec_1", kind: "task", task: "t", workspace: "demo-repo", runDir: "/secret/run", mode: "assisted", profile: "standard",
    provider: "mock", model: "m", status: "RUNNING", riskLevel: "MEDIUM", complexity: "LOW", classification: { type: "repo" },
    config: { retryLimit: 5, tokenBudget: 9000 }, retryCount: 2, tokensIn: 10, tokensOut: 5, contextTokens: 7, createdAt: t0,
    startedAt: t0, finishedAt: new Date(t0.getTime() + 2500),
  });
  assert.equal(e.taskType, "repo");
  assert.equal(e.permissionProfile, "standard");
  assert.equal(e.tokensUsed, 15);
  assert.equal(e.retryLimit, 5);
  assert.equal(e.durationMs, 2500);
  assert.equal(e.mockMode, true);
  assert.equal(JSON.stringify(e).includes("/secret/run"), false);
});

test("steps are upper-cased and carry the highest risk of their tool calls", () => {
  const s = publicStep({ id: "s1", idx: 0, title: "x", kind: "edit", description: "d", status: "completed", attempts: 3, result: { summary: "ok" } }, [
    { stepId: "s1", risk: "LOW" }, { stepId: "s1", risk: "HIGH" }, { stepId: "other", risk: "CRITICAL" },
  ]);
  assert.equal(s.status, "COMPLETED");
  assert.equal(s.riskLevel, "HIGH");
  assert.equal(s.retries, 2);
  assert.equal(s.outputSummary, "ok");
});

test("blocked tool calls surface as denied and flag neutralised prompt injection", () => {
  const blocked = publicToolCall({ id: "c1", tool: "shell", args: {}, risk: "HIGH", decision: "denied", status: "blocked", result: { output: "nope" }, createdAt: t0 });
  assert.equal(blocked.status, "denied");
  assert.equal(blocked.output, "nope");
  const scrape = publicToolCall({ id: "c2", tool: "olostep_scrape", args: {}, risk: "HIGH", decision: "approved", status: "ok", createdAt: t0,
    result: { output: "x", meta: { source: "olostep", endpoint: "/v1/scrapes", mock: true }, data: { injectionDetected: true, injectionMatches: ["ignore previous"] } } });
  assert.equal(scrape.injectionDetected, true);
  assert.equal(scrape.integration.mock, true);
});

test("approvals expose the exact args hash, an expiry derived from the timeout, and modified args", () => {
  const a = publicApproval({ id: "a1", executionId: "e", tool: "delete_file", args: { path: "x" }, actionHash: "abc", risk: "HIGH", status: "modification_requested",
    modifiedArgs: { path: "y" }, files: ["x"], createdAt: t0 }, { id: "e", task: "t", mode: "assisted", workspace: "w", status: "RUNNING", config: { approvalTimeoutMs: 60000 } });
  assert.equal(a.argsHash, "abc");
  assert.equal(a.expiresAt, new Date(t0.getTime() + 60000).toISOString());
  assert.deepEqual(a.modifiedArgs, { path: "y" });
});

test("verification, event, plan and chain views", () => {
  assert.equal(publicVerification({ id: "v", type: "pytest", validator: "pytest -q", passed: false, exitCode: 1, attempt: 0, output: "", createdAt: t0 }).kind, "pytest");
  const ev = publicEvent({ seq: 4, type: "state.changed", payload: { from: "RUNNING", to: "VERIFYING" }, ts: "2026-01-01T00:00:00.000Z", hash: "h" });
  assert.match(ev.message, /RUNNING → VERIFYING/);
  const plan = buildPlan({ plan: [{ title: "a", kind: "inspect", description: "d", dependsOn: [] }], classification: { type: "repo", risk: "LOW" }, riskLevel: "LOW", complexity: "LOW" },
    [{ type: "plan.fallback", ts: "x" }, { type: "plan.invalid", ts: "y" }]);
  assert.match(plan.source, /template/);
  assert.equal(plan.rejectedModelPlans, 1);
  assert.equal(buildPlan({ plan: null }, []), null);
  const ok = chainView({ valid: true }, [{ hash: "h1" }, { hash: "h2" }]);
  assert.deepEqual([ok.intact, ok.events, ok.head], [true, 2, "h2"]);
  const broken = chainView({ valid: false, reason: "record content does not match its hash (modified)" }, []);
  assert.equal(broken.intact, false);
  assert.equal(broken.issues.length, 1);
});

test("describeEvent covers the modify-approval event", () => {
  assert.match(describeEvent({ type: "approval.modified", payload: { tool: "edit_file", originalHash: "aaaaaaaaaaaa", newHash: "bbbbbbbbbbbb" } }), /fresh approval required/);
});
