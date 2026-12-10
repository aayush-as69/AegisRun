import { json, bad } from "@/lib/api.js";
import { cancelExecution } from "@/lib/harness/orchestrator.js";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// Alias of POST /control {action:"cancel"} so clients of either API style work.
export async function POST(_req, { params }) {
  const { id } = await params;
  return (await cancelExecution(id)) ? json({ ok: true }) : bad("execution is not active", 409);
}
