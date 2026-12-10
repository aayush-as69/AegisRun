import { desc, eq } from "drizzle-orm";
import { db } from "@/db";
import { approvals, executions } from "@/db/schema";
import { json, boot } from "@/lib/api.js";
import { publicApproval } from "@/lib/harness/present.js";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req) {
  await boot();
  const status = new URL(req.url).searchParams.get("status");
  const rows = await db.select({ a: approvals, e: executions }).from(approvals).leftJoin(executions, eq(approvals.executionId, executions.id)).orderBy(desc(approvals.createdAt)).limit(150);
  const all = rows.map((r) => publicApproval(r.a, r.e));
  return json({ approvals: status ? all.filter((a) => a.status === status) : all, pending: all.filter((a) => a.status === "pending").length });
}
