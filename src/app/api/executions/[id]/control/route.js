import { json, bad, boot, guardExecution, denied } from "@/lib/api.js";
import { cancelExecution, pauseExecution, resumeExecution, rollbackExecution } from "@/lib/harness/orchestrator.js";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req, { params }) {
  const { id } = await params;
  const g = await guardExecution(req, "executions:control", id);
  if (denied(g)) return g;
  await boot();
  const { action, reason, checkpointId } = await req.json().catch(() => ({}));
  const why = typeof reason === "string" ? reason.slice(0, 300) : undefined;
  if (action === "cancel") return (await cancelExecution(id, why)) ? json({ ok: true }) : bad("execution is not active", 409);
  if (action === "pause") return (await pauseExecution(id, why)) ? json({ ok: true, note: "the worker pauses at the next step boundary after saving a checkpoint" }) : bad("execution cannot be paused in its current state", 409);
  if (action === "resume") return (await resumeExecution(id, why ? { reason: why } : {})) ? json({ ok: true }) : bad("execution cannot be resumed (finished, already queued or running)", 409);
  if (action === "rollback") {
    if (checkpointId !== undefined && typeof checkpointId !== "string") return bad("checkpointId must be a string");
    try {
      return json({ ok: true, ...(await rollbackExecution(id, checkpointId, { name: g.principal.name })) });
    } catch (e) {
      return bad(e.message, 409);
    }
  }
  return bad("action must be 'pause', 'resume', 'cancel' or 'rollback'");
}
