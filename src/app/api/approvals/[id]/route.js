import { json, bad } from "@/lib/api.js";
import { decideApproval } from "@/lib/harness/orchestrator.js";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req, { params }) {
  const { id } = await params;
  const { decision, note, modifiedArgs } = await req.json().catch(() => ({}));
  try {
    const status = await decideApproval(id, decision, note || "", modifiedArgs ?? null);
    return json({ ok: true, status });
  } catch (e) {
    return bad(e.message, 409);
  }
}
