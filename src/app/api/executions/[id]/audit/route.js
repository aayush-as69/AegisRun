import { eq } from "drizzle-orm";
import { db } from "@/db";
import { approvals, toolCalls, verifications } from "@/db/schema";
import { bad } from "@/lib/api.js";
import { getExecution } from "@/lib/harness/orchestrator.js";
import { rawChain, chainStatus } from "@/lib/harness/events.js";
import { redactDeep } from "@/lib/harness/util.js";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(_req, { params }) {
  const { id } = await params;
  const ex = await getExecution(id);
  if (!ex) return bad("execution not found", 404);
  const [chain, status, calls, vers, aps] = await Promise.all([
    rawChain(id), chainStatus(id),
    db.select().from(toolCalls).where(eq(toolCalls.executionId, id)),
    db.select().from(verifications).where(eq(verifications.executionId, id)),
    db.select().from(approvals).where(eq(approvals.executionId, id)),
  ]);
  const { report, runDir, ...exec } = ex;
  const body = JSON.stringify(redactDeep({ exportedAt: new Date().toISOString(), format: "aegisrun-audit-v1", integrity: status, execution: exec, approvals: aps, toolCalls: calls, verifications: vers, eventChain: chain }), null, 2);
  return new Response(body, { headers: { "Content-Type": "application/json", "Content-Disposition": `attachment; filename="audit-${id}.json"` } });
}
