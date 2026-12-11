import { json, guard, denied } from "../../../lib/api.js";
import { commandCenter } from "../../../lib/harness/command-center.js";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// GET /api/command — live executions, pending approvals, workers, queue and items needing attention (workspace-scoped).
export async function GET(req) {
  const g = await guard(req, "read");
  if (denied(g)) return g;
  return json(await commandCenter({ principal: g.principal }));
}
