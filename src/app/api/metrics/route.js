import { eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { events, executions, verifications } from "@/db/schema";
import { json, boot, guard, denied } from "@/lib/api.js";
import { dashboardMetrics, benchmarkSummary } from "@/lib/harness/metrics.js";
import { listProviders } from "@/lib/harness/adapters/index.js";
import { crustdataStatus } from "@/lib/harness/integrations/crustdata.js";
import { olostepStatus } from "@/lib/harness/integrations/olostep.js";
import { desc } from "drizzle-orm";
import { publicExecution } from "@/lib/harness/present.js";
import { sandboxStatus } from "@/lib/harness/sandbox.js";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req) {
  const g = await guard(req, "read", { global: true });
  if (denied(g)) return g;
  await boot();
  const m = await dashboardMetrics();
  const taskIds = (await db.select({ id: executions.id }).from(executions).where(eq(executions.kind, "task"))).map((r) => r.id);
  const tok = taskIds.length ? await db.select({ n: sql`coalesce(sum(${executions.tokensIn} + ${executions.tokensOut}),0)::int` }).from(executions).where(inArray(executions.id, taskIds)) : [{ n: 0 }];
  const fail = taskIds.length ? await db.select({ errorClass: sql`${events.payload}->>'errorClass'`, n: sql`count(*)::int` }).from(events).where(sql`${events.type} = 'failure.detected' and ${inArray(events.executionId, taskIds)}`).groupBy(sql`${events.payload}->>'errorClass'`) : [];
  const usage = (prefix) => m.toolUsage.filter((t) => t.name.startsWith(prefix)).reduce((a, t) => a + t.value, 0);
  const recentRows = await db.select().from(executions).where(eq(executions.kind, "task")).orderBy(desc(executions.createdAt)).limit(8);
  const recentIds = recentRows.map((x) => x.id);
  const ver = recentIds.length ? await db.select({ id: verifications.executionId, n: sql`count(*)::int` }).from(verifications).where(inArray(verifications.executionId, recentIds)).groupBy(verifications.executionId) : [];
  let bench = null;
  try {
    const b = await benchmarkSummary();
    if (b.selected && b.overall) bench = { batchId: b.selected.batchId, provider: b.selected.provider, model: b.selected.model, simulated: b.selected.simulated, createdAt: b.selected.createdAt, harness: b.overall.harness, standalone: b.overall.standalone };
  } catch {}
  return json({
    metrics: {
      totals: { ...m.totals, tokensUsed: tok[0].n },
      chart: m.successByDay.map((d) => ({ date: d.day, completed: d.completed, failed: d.failed })),
      toolUsage: m.toolUsage.map((t) => ({ tool: t.name, calls: t.value })),
      failureBreakdown: fail.map((f) => ({ failureType: f.errorClass || "unknown", total: f.n })).sort((a, b) => b.total - a.total),
      recent: recentRows.map((x) => publicExecution(x, { verificationRuns: ver.find((v) => v.id === x.id)?.n || 0 })),
      recentFailures: m.recentFailures,
      integrationSummary: { crustdata: { calls: usage("crustdata_"), mode: crustdataStatus().mode }, olostep: { calls: usage("olostep_"), mode: olostepStatus().mode } },
      benchmark: bench,
      sandbox: sandboxStatus(),
    },
    adapters: listProviders(),
  });
}
