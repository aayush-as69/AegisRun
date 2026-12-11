// Aggregations for the dashboard and benchmark lab. Everything is computed from persisted records.
import { desc, eq, inArray, sql } from "drizzle-orm";
import { db, pool } from "../../db/index.js";
import { approvals, events, executions, toolCalls, verifications } from "../../db/schema.js";
import { SCENARIOS } from "./fixtures.js";
import { benchmarkState, listBatches, loadBatch, MAX_TRIALS } from "./benchmark.js";
import { analyseBatch, MODES, DEFAULT_MODES } from "./bench-stats.js";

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

export async function benchmarkSummary(batchId) {
  const recorded = await listBatches(50);
  // Batches recorded before batch rows existed are listed from their runs.
  const legacy = await pool.query("SELECT batch_id, MIN(created_at) AS created_at, MIN(provider) AS provider, MIN(model) AS model, BOOL_OR(simulated) AS simulated, COUNT(*)::int AS runs FROM benchmark_runs WHERE batch_id NOT IN (SELECT id FROM benchmark_batches) GROUP BY batch_id ORDER BY MIN(created_at) DESC LIMIT 20");
  const counts = Object.fromEntries((await pool.query("SELECT batch_id, COUNT(*)::int AS n FROM benchmark_runs GROUP BY batch_id")).rows.map((r) => [r.batch_id, r.n]));
  const batches = [
    ...recorded.map((b) => ({ batchId: b.id, createdAt: b.createdAt.toISOString(), provider: b.provider, model: b.model, simulated: b.simulated, modes: b.modes, trials: b.trials, status: b.status, runs: counts[b.id] || 0, totalRuns: b.totalRuns })),
    ...legacy.rows.map((r) => ({ batchId: r.batch_id, createdAt: new Date(r.created_at).toISOString(), provider: r.provider, model: r.model, simulated: r.simulated, modes: null, trials: null, status: "legacy", runs: r.runs, totalRuns: r.runs })),
  ].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const chosen = batchId || batches[0]?.batchId;
  const loaded = chosen ? await loadBatch(chosen) : null;
  const scenarios = Object.values(SCENARIOS);
  return {
    state: benchmarkState(),
    batches,
    selected: loaded ? { ...loaded.batch, batchId: loaded.batch.id, runs: loaded.runs.length } : null,
    analysis: loaded ? analyseBatch(loaded.batch, loaded.runs, scenarios) : null,
    runs: loaded ? loaded.runs.map((r) => ({ id: r.id, scenario: r.scenario, mode: r.mode, completed: r.completed, claimedSuccess: r.claimedSuccess, retries: r.retries, toolFailures: r.toolFailures, durationMs: r.durationMs, tokens: r.tokens, unsafeBlocked: r.unsafeBlocked, executionId: r.executionId, trial: r.details?.trial ?? 0, infrastructureFailure: r.details?.infrastructureFailure || null, note: r.details?.infrastructureFailure || r.details?.note || r.details?.error || "" })) : [],
    catalog: { modes: Object.entries(MODES).map(([id, m]) => ({ id, ...m })), defaultModes: DEFAULT_MODES, scenarios: scenarios.map((s) => ({ id: s.id, title: s.title, category: s.category, description: s.description })), maxTrials: MAX_TRIALS },
    methodology: "Measured results only. Success = a hidden acceptance suite passes in the sandbox. Every mode uses the same provider, model and fixtures; the basic agent and the ablations are the same execution loop with named harness guarantees switched off.",
  };
}
