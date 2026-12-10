import { json, bad, guardExecution, denied } from "@/lib/api.js";
import { cancelExecution } from "@/lib/harness/orchestrator.js";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// Alias of POST /control {action:"cancel"} so clients of either API style work.
export async function POST(req, { params }) {
  const { id } = await params;
  const g = await guardExecution(req, "executions:control", id);
  if (denied(g)) return g;
  return (await cancelExecution(id)) ? json({ ok: true }) : bad("execution is not active", 409);
}
