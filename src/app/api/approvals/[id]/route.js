import { json, bad, guard, denied } from "@/lib/api.js";
import { pool } from "@/db";
import { inScope } from "@/lib/harness/auth.js";
import { decideApproval } from "@/lib/harness/orchestrator.js";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req, { params }) {
  const { id } = await params;
  const row = (await pool.query("SELECT e.workspace, e.created_by FROM approvals a JOIN executions e ON e.id = a.execution_id WHERE a.id = $1", [id])).rows[0];
  const g = await guard(req, "approvals:decide", row ? { resource: { workspace: row.workspace, ownerId: row.created_by } } : {});
  if (denied(g)) return g;
  if (!row || !inScope(g.principal, row.workspace)) return bad("approval not found", 404);
  const { decision, note, modifiedArgs } = await req.json().catch(() => ({}));
  if (note !== undefined && typeof note !== "string") return bad("note must be a string");
  try {
    const status = await decideApproval(id, decision, note || "", modifiedArgs ?? null, { id: g.principal.id, name: g.principal.name });
    return json({ ok: true, status });
  } catch (e) {
    return bad(e.message, 409);
  }
}
