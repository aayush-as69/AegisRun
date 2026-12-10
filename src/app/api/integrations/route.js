import { desc, sql } from "drizzle-orm";
import { db } from "@/db";
import { toolCalls } from "@/db/schema";
import { json, bad, guard, denied } from "@/lib/api.js";
import { crustdata, crustdataStatus } from "@/lib/harness/integrations/crustdata.js";
import { olostep, olostepStatus } from "@/lib/harness/integrations/olostep.js";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// Usage ledger derived from recorded tool calls (no extra table: the audited tool_calls rows are the source of truth).
export async function GET(req) {
  const g = await guard(req, "read", { global: true });
  if (denied(g)) return g;
  const rows = await db.select().from(toolCalls).where(sql`${toolCalls.tool} like 'crustdata\\_%' or ${toolCalls.tool} like 'olostep\\_%'`).orderBy(desc(toolCalls.createdAt)).limit(100);
  const ledger = rows.map((r) => ({
    id: r.id,
    executionId: r.executionId,
    provider: r.tool.startsWith("crustdata_") ? "crustdata" : "olostep",
    operation: r.tool,
    status: r.status === "blocked" ? "denied" : r.status,
    mock: Boolean(r.result?.meta?.mock),
    latencyMs: r.durationMs,
    attempts: r.result?.meta?.attempts ?? null,
    errorClass: r.errorClass,
    createdAt: r.createdAt.toISOString(),
  }));
  return json({ status: { crustdata: crustdataStatus(), olostep: olostepStatus() }, ledger });
}

// Operator-initiated connectivity probe (not an agent action; does not go through the approval flow).
export async function POST(req) {
  const g = await guard(req, "integrations:probe", { global: true });
  if (denied(g)) return g;
  const b = await req.json().catch(() => ({}));
  const t0 = Date.now();
  let r;
  try {
    if (b.provider === "crustdata") r = await crustdata.companySearch({ query: "developer infrastructure", limit: 1 });
    else if (b.provider === "olostep") r = await olostep.search({ query: "example devtools documentation", limit: 1 });
    else return bad("provider must be crustdata or olostep");
  } catch (e) {
    return bad(`probe failed: ${e.message}`, 502);
  }
  return json({ ok: Boolean(r.ok), provider: b.provider, mock: Boolean(r.meta?.mock), latencyMs: Date.now() - t0, error: r.ok ? null : r.error, errorClass: r.ok ? null : r.errorClass, meta: r.meta || null });
}
