// Pure parts of the Command Center, Security Center and Context Inspector.
import test from "node:test";
import assert from "node:assert/strict";
import { contextProfile } from "../../src/lib/harness/context-inspect.js";
import { wirePayload } from "../../src/lib/harness/adapters/index.js";
import { estimateTokens } from "../../src/lib/harness/util.js";
import { attentionItems } from "../../src/lib/harness/command-center.js";
import { postureFindings, blockedSeverity, incidentSummary, clampDays } from "../../src/lib/harness/security-center.js";

const action = (i, extra = {}) => ({ id: `call_${i}`, step: 1, tool: "read_file", ok: true, args: { path: `f${i}.py` }, output: "x".repeat(40), ...extra });

test("context profile measures the exact payload a real provider receives", () => {
  const ctx = {
    objective: "Fix the failing tests",
    plan: [{ idx: 0, title: "Inspect", kind: "inspect" }],
    history: [{ summary: "earlier work", evidence: ["call_1", "call_2"] }],
    recentActions: [action(1), action(2)],
    failureText: "E   assert 1 == 2\n".repeat(5),
    retrievedMemories: [{ id: "mem_1", kind: "issue", score: 0.4321, content: "pricing bug" }],
    tools: [{ name: "read_file" }, { name: "edit_file" }],
    step: { idx: 2, title: "Fix", kind: "fix" },
    attempt: 1,
    allActions: Array.from({ length: 45 }, (_, i) => action(i, i < 5 ? { compacted: true } : {})),
    somethingNew: { a: 1 },
  };
  const p = contextProfile(ctx, { budget: 6000, compactions: 2 });
  const wire = wirePayload(ctx);
  assert.equal(wire.ledger.length, 40, "full ledger is trimmed exactly as the adapter does");
  assert.equal(p.sections.find((s) => s.key === "ledger").tokens, estimateTokens(JSON.stringify(wire.ledger)));
  assert.equal(p.sections.find((s) => s.key === "objective").tokens, estimateTokens("Fix the failing tests"));
  assert.ok(p.sections.find((s) => s.key === "other"), "unknown fields are counted, not dropped");
  assert.equal(p.total, p.sections.reduce((a, s) => a + s.tokens, 0));
  assert.equal(p.details.ledgerDropped, 5);
  assert.equal(p.details.compactedActionsInLedger, 5);
  assert.deepEqual(p.details.retrievedMemories, [{ id: "mem_1", kind: "issue", score: 0.43 }]);
  assert.equal(p.details.historyEvidenceRefs, 2);
  assert.deepEqual(p.details.toolsOffered, ["read_file", "edit_file"]);
  assert.equal(p.compactions, 2);
  assert.ok(!JSON.stringify(p).includes("pricing bug"), "memory content is not copied into the profile");
  // Section order follows the display order, and empty sections are omitted.
  assert.deepEqual(p.sections.slice(0, 2).map((s) => s.key), ["objective", "plan"]);
  assert.equal(contextProfile({ objective: "x", activeErrors: [] }).sections.length, 1);
});

test("attention items: stalled and orphaned runs, slow risky approvals, no workers, ordering", () => {
  const items = attentionItems({
    active: [
      { id: "e1", status: "RUNNING", worker: { id: "w1", leaseExpired: true }, orphaned: false },
      { id: "e2", status: "RUNNING", worker: null, orphaned: true },
      { id: "e3", status: "PAUSED", worker: null, orphaned: false },
    ],
    approvals: [{ id: "a1", executionId: "e1", risk: "HIGH", tool: "delete_file", waitingMs: 11 * 60_000 }, { id: "a2", executionId: "e1", risk: "LOW", tool: "x", waitingMs: 60_000 }],
    workers: [],
    queue: { queued: 2 },
    deadJobs: [{ execution_id: "e9", last_error: "lease expired" }],
  });
  assert.deepEqual(items.map((i) => i.kind), ["stalled", "orphaned", "approval", "no_workers", "dead_letter", "paused"]);
  assert.equal(items.find((i) => i.kind === "approval").approvalId, "a1", "a one-minute wait is not flagged");
  assert.deepEqual(attentionItems({ queue: { queued: 1 }, workers: [{ alive: true }] }), []);
});

test("posture findings rank critical problems first and depend only on inputs", () => {
  const f = postureFindings({ sb: { ready: true, isolatedExecution: false }, auth: { mode: "disabled", warning: "w" }, tokens: { activeAdmins: 5, neverExpire: 2, unusedFor30Days: 0 }, broken: 1, production: true });
  assert.deepEqual(f.map((x) => x.severity), ["critical", "critical", "critical", "medium", "low"]);
  assert.ok(f.some((x) => /audit chain/.test(x.title)));
  assert.deepEqual(postureFindings({ sb: { ready: true, isolatedExecution: true, runtime: "runsc" }, auth: { mode: "required" }, tokens: null }), []);
  assert.equal(postureFindings({ sb: { ready: false }, auth: { mode: "required" } })[0].title, "No sandbox available");
});

test("incident helpers", () => {
  assert.equal(blockedSeverity({ decision: "invalid", risk: "CRITICAL" }), "low");
  assert.equal(blockedSeverity({ decision: "denied", risk: "CRITICAL" }), "critical");
  assert.equal(blockedSeverity({ decision: "denied", risk: "MEDIUM" }), "medium");
  assert.match(incidentSummary({ type: "sandbox.unavailable", payload: { reasons: ["image missing"] } }), /no sandbox: image missing/);
  assert.match(incidentSummary({ type: "security.injection_detected", payload: { tool: "olostep_scrape", source: "https://x.test", patterns: ["override"], handling: "neutralised" } }), /olostep_scrape \(https:\/\/x\.test\): override — neutralised/);
  assert.equal(clampDays("abc"), 30);
  assert.equal(clampDays(500), 90);
  assert.equal(clampDays(0), 1);
});
