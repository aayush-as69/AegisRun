import { asc, desc, eq } from "drizzle-orm";
import { db } from "@/db";
import { approvals, checkpoints, steps, toolCalls, verifications } from "@/db/schema";
import { json, boot, guardExecution, denied } from "@/lib/api.js";
import { isRunning, transitionsFor } from "@/lib/harness/orchestrator.js";
import { liveJob } from "@/lib/harness/queue.js";
import { listEvents, chainStatus } from "@/lib/harness/events.js";
import { ContextWindow } from "@/lib/harness/memory.js";
import { ACTIVE, buildPlan, chainView, publicApproval, publicEvent, publicExecution, publicStep, publicToolCall, publicVerification } from "@/lib/harness/present.js";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req, { params }) {
  const { id } = await params;
  const g = await guardExecution(req, "read", id);
  if (denied(g)) return g;
  await boot();
  const ex = g.ex;
  const [st, calls, vers, aps, evs, chain, cps] = await Promise.all([
    db.select().from(steps).where(eq(steps.executionId, id)).orderBy(asc(steps.idx)),
    db.select().from(toolCalls).where(eq(toolCalls.executionId, id)).orderBy(asc(toolCalls.createdAt)),
    db.select().from(verifications).where(eq(verifications.executionId, id)).orderBy(asc(verifications.createdAt)),
    db.select().from(approvals).where(eq(approvals.executionId, id)).orderBy(asc(approvals.createdAt)),
    listEvents(id),
    chainStatus(id),
    db.select().from(checkpoints).where(eq(checkpoints.executionId, id)).orderBy(desc(checkpoints.createdAt)).limit(50),
  ]);
  const last = cps.find((c) => c.kind === "step");
  let context = null;
  if (last?.state?.context) {
    const cw = ContextWindow.fromJSON(last.state.context);
    context = { budget: cw.budget, tokens: cw.tokens(), summaries: cw.summaries, compactions: cw.compactions, errors: cw.errors, retrieved: cw.retrieved, ledgerSize: cw.ledger.length, nextStep: last.state.nextStep };
  }
  const compactions = evs.filter((e) => e.type === "context.compacted").length;
  const failures = evs
    .filter((e) => ["failure.detected", "failure.diagnosed", "recovery.scheduled"].includes(e.type))
    .map((e) => ({ seq: e.seq, type: e.type, ts: e.ts, payload: e.payload }));
  return json({
    execution: {
      ...publicExecution(ex, { verificationRuns: vers.length, compactions, active: ACTIVE.has(ex.status), running: isRunning(id) || (await liveJob(id))?.status === "leased", queued: (await liveJob(id))?.status === "queued", control: ex.control || null }),
      transitions: (await transitionsFor(id)).map((t) => ({ from: t.fromState, to: t.toState, reason: t.reason, actor: t.actor, at: t.at })),
      plan: buildPlan(ex, evs),
      report: ex.report || null,
    },
    steps: st.map((s) => publicStep(s, calls)),
    toolCalls: calls.map(publicToolCall),
    verifications: vers.map(publicVerification),
    approvals: aps.map((a) => publicApproval(a, ex)),
    events: evs.map(publicEvent),
    failures,
    audit: chainView(chain, evs),
    checkpoints: cps.map((c) => ({ id: c.id, kind: c.kind, label: c.kind, stepIndex: c.stepIdx, tokenCount: c.tokenCount, createdAt: c.createdAt })),
    context,
  });
}
