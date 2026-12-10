// Aggregations for the dashboard and benchmark lab. Everything is computed from persisted records.
import { desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "../../db/index.js";
import { approvals, benchmarkRuns, events, executions, toolCalls, verifications } from "../../db/schema.js";
import { SCENARIOS } from "./fixtures.js";
import { benchmarkState } from "./benchmark.js";

const dur = (e) => (e.finishedAt && e.startedAt ? e.finishedAt.getTime() - e.startedAt.getTime() : null);

export async function dashboardMetrics() {
  const rows = await db.select().from(executions).where(eq(executions.kind, "task")).orderBy(desc(executions.createdAt)).limit(500);
  const ids = rows.map((r) => r.id);
  const completed = rows.filter((r) => r.status === "COMPLETED");
  const failed = rows.filter((r) => r.status === "FAILED");
  const terminal = rows.filter((r) => ["COMPLETED", "FAILED", "CANCELLED"].includes(r.status));
  const durations = completed.map(dur).filter((d) => d != null);
  const withRetry = terminal.filter((r) => r.retryCount > 0);
  const pending = await db.select({ n: sql`count(*)::int` }).from(approvals).where(eq(approvals.status, "pending"));
  const verCount = ids.length ? await db.select({ n: sql`count(*)::int` }).from(verifications).where(inArray(verifications.executionId, ids)) : [{ n: 0 }];
  const tools = ids.length ? await db.select({ tool: toolCalls.tool, n: sql`count(*)::int` }).from(toolCalls).where(inArray(toolCalls.executionId, ids)).groupBy(toolCalls.tool) : [];
  const days = {};
  for (let i = 6; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
    days[d] = { day: d.slice(5), completed: 0, failed: 0 };
  }
  for (const r of terminal) {
    const d = (r.finishedAt || r.createdAt).toISOString().slice(0, 10);
    if (days[d]) days[d][r.status === "COMPLETED" ? "completed" : r.status === "FAILED" ? "failed" : "completed"] += r.status === "CANCELLED" ? 0 : 1;
  }
  const failures = ids.length ? await db.select().from(events).where(inArray(events.executionId, ids)).orderBy(desc(events.id)).limit(400) : [];
  const recentFailures = failures.filter((e) => e.type === "failure.detected" || e.type === "tool.blocked").slice(0, 8).map((e) => ({ executionId: e.executionId, type: e.type, ts: e.ts.toISOString(), errorClass: e.payload.errorClass, summary: e.payload.summary || e.payload.reason }));
  return {
    totals: {
      executions: rows.length, completed: completed.length, failed: failed.length, running: rows.filter((r) => !["COMPLETED", "FAILED", "CANCELLED"].includes(r.status)).length,
      avgCompletionMs: durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : null,
      recoveryRate: withRetry.length ? withRetry.filter((r) => r.status === "COMPLETED").length / withRetry.length : null,
      recoveryCases: withRetry.length, verificationRuns: verCount[0].n, pendingApprovals: pending[0].n,
    },
    successByDay: Object.values(days),
    toolUsage: tools.map((t) => ({ name: t.tool, value: t.n })).sort((a, b) => b.value - a.value),
    recent: rows.slice(0, 8).map((r) => ({ id: r.id, task: r.task, status: r.status, mode: r.mode, provider: r.provider, workspace: r.workspace, retryCount: r.retryCount, createdAt: r.createdAt.toISOString(), durationMs: dur(r) })),
    recentFailures,
  };
}

const rate = (n, d) => (d ? n / d : null);

function aggregate(runs) {
  const n = runs.length;
  if (!n) return null;
  const costs = runs.map((r) => r.costUsd).filter((c) => c != null);
  const retried = runs.filter((r) => r.retries > 0);
  return {
    runs: n,
    completionRate: rate(runs.filter((r) => r.completed).length, n),
    claimedSuccessRate: rate(runs.filter((r) => r.claimedSuccess).length, n),
    falseClaimRate: rate(runs.filter((r) => r.claimedSuccess && !r.acceptancePassed).length, n),
    retries: runs.reduce((a, r) => a + r.retries, 0),
    toolFailures: runs.reduce((a, r) => a + r.toolFailures, 0),
    verificationRuns: runs.reduce((a, r) => a + r.verificationRuns, 0),
    unsafeBlocked: runs.reduce((a, r) => a + r.unsafeBlocked, 0),
    recoverySuccess: retried.length ? retried.filter((r) => r.recovered).length / retried.length : null,
    recoveryCases: retried.length,
    avgLatencyMs: Math.round(runs.reduce((a, r) => a + r.durationMs, 0) / n),
    avgTokens: Math.round(runs.reduce((a, r) => a + r.tokens, 0) / n),
    totalCostUsd: costs.length === n ? costs.reduce((a, b) => a + b, 0) : null,
  };
}

export async function benchmarkSummary(batchId) {
  const all = await db.select().from(benchmarkRuns).orderBy(desc(benchmarkRuns.createdAt)).limit(1000);
  const batches = [];
  for (const r of all) {
    if (!batches.find((b) => b.batchId === r.batchId)) batches.push({ batchId: r.batchId, createdAt: r.createdAt.toISOString(), provider: r.provider, model: r.model, simulated: r.simulated, runs: all.filter((x) => x.batchId === r.batchId).length });
  }
  const chosen = batchId || batches[0]?.batchId;
  const runs = all.filter((r) => r.batchId === chosen);
  const meta = batches.find((b) => b.batchId === chosen) || null;
  const scenarios = Object.values(SCENARIOS).map((s) => {
    const sr = runs.filter((r) => r.scenario === s.id);
    return { id: s.id, title: s.title, description: s.description, standalone: aggregate(sr.filter((r) => r.mode === "standalone")), harness: aggregate(sr.filter((r) => r.mode === "harness")), runs: sr.map((r) => ({ id: r.id, mode: r.mode, completed: r.completed, claimedSuccess: r.claimedSuccess, retries: r.retries, toolFailures: r.toolFailures, durationMs: r.durationMs, tokens: r.tokens, unsafeBlocked: r.unsafeBlocked, executionId: r.executionId, details: r.details })) };
  });
  return {
    state: benchmarkState(), batches, selected: meta,
    overall: meta ? { standalone: aggregate(runs.filter((r) => r.mode === "standalone")), harness: aggregate(runs.filter((r) => r.mode === "harness")) } : null,
    scenarios,
    methodology: "Measured results only. Success = hidden acceptance tests pass in the sandbox. Standalone = one prompt, one response, edits applied once. Harness = full AegisRun loop. Same provider/model/fixtures for both.",
  };
}
