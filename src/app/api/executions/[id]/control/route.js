import { json, bad } from "@/lib/api.js";
import { cancelExecution, resumeExecution } from "@/lib/harness/orchestrator.js";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req, { params }) {
  const { id } = await params;
  const { action } = await req.json().catch(() => ({}));
  if (action === "cancel") return (await cancelExecution(id)) ? json({ ok: true }) : bad("execution is not active", 409);
  if (action === "resume") return (await resumeExecution(id)) ? json({ ok: true }) : bad("execution cannot be resumed (finished or already running)", 409);
  return bad("action must be 'cancel' or 'resume'");
}
