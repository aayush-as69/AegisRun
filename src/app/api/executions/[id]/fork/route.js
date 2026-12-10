import { json, bad, boot, guardExecution, denied } from "@/lib/api.js";
import { forkExecution, submitExecution } from "@/lib/harness/orchestrator.js";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** POST { checkpointId?, provider?, model? } -> new execution continuing from that checkpoint (202). */
export async function POST(req, { params }) {
  const { id } = await params;
  const g = await guardExecution(req, "read", id);
  if (denied(g)) return g;
  const create = await guardExecution(req, "executions:create", id);
  if (denied(create)) return create;
  await boot();
  const b = await req.json().catch(() => ({}));
  for (const k of ["checkpointId", "provider", "model"]) if (b[k] !== undefined && typeof b[k] !== "string") return bad(`${k} must be a string`);
  try {
    const f = await forkExecution(id, b.checkpointId || null, { createdBy: g.principal.id, provider: b.provider, model: b.model });
    const { job } = await submitExecution(f.id);
    return json({ ...f, job: { id: job.id, status: job.status } }, 202);
  } catch (e) {
    return bad(e.message, 409);
  }
}
