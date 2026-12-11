import { json, guard, denied } from "../../../lib/api.js";
import { securityOverview } from "../../../lib/harness/security-center.js";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// GET /api/security?days=30 — posture, incidents, blocked actions, approvals, audit re-verification. Global scope only;
// the token summary is included for admins.
export async function GET(req) {
  const g = await guard(req, "read", { global: true });
  if (denied(g)) return g;
  return json(await securityOverview({ days: new URL(req.url).searchParams.get("days") || 30, principal: g.principal }));
}
