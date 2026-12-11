import { json, guardExecution, denied } from "../../../../../lib/api.js";
import { contextTimeline } from "../../../../../lib/harness/context-inspect.js";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// GET → every model call with the measured profile of the context it was given, plus compactions.
export async function GET(req, { params }) {
  const { id } = await params;
  const g = await guardExecution(req, "read", id);
  if (denied(g)) return g;
  return json(await contextTimeline(id, g.ex));
}
