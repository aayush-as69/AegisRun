import { desc, inArray, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { executions, verifications, events } from "@/db/schema";
import { json, bad, boot } from "@/lib/api.js";
import { createExecution, submitExecution } from "@/lib/harness/orchestrator.js";
import { WORKSPACES } from "@/lib/harness/fixtures.js";
import { listProviders } from "@/lib/harness/adapters/index.js";
import { publicExecution } from "@/lib/harness/present.js";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req) {
  await boot();
  const kind = new URL(req.url).searchParams.get("kind") || "task";
  const rows = (await db.select().from(executions).orderBy(desc(executions.createdAt)).limit(150)).filter((r) => r.kind === kind);
  const ids = rows.map((r) => r.id);
  const ver = ids.length ? await db.select({ id: verifications.executionId, n: sql`count(*)::int` }).from(verifications).where(inArray(verifications.executionId, ids)).groupBy(verifications.executionId) : [];
  const comp = ids.length ? await db.select({ id: events.executionId, n: sql`count(*)::int` }).from(events).where(sql`${events.type} = 'context.compacted' and ${inArray(events.executionId, ids)}`).groupBy(events.executionId) : [];
  return json({
    executions: rows.map((r) => publicExecution(r, { verificationRuns: ver.find((v) => v.id === r.id)?.n || 0, compactions: comp.find((c) => c.id === r.id)?.n || 0 })),
  });
}

export async function POST(req) {
  await boot();
  let b;
  try {
    b = await req.json();
  } catch {
    return bad("invalid JSON body");
  }
  if (typeof b.task !== "string" || b.task.trim().length < 5) return bad("task must be a string of at least 5 characters");
  if (!WORKSPACES[b.workspace] || WORKSPACES[b.workspace].benchmark) return bad("workspace is not an authorized workspace");
  // No implicit provider: the simulated "mock" provider runs only when it is explicitly selected.
  if (typeof b.provider !== "string" || !b.provider) return bad("provider is required (use 'mock' explicitly for the simulated test provider)");
  const provider = b.provider;
  const p = listProviders().find((x) => x.id === provider);
  if (!p) return bad(`unknown provider '${provider}'`);
  if (!p.configured) return bad(`provider '${provider}' is not configured: set ${p.envVars[0]} on the server`);
  if (!["observe", "assisted", "autonomous"].includes(b.mode)) return bad("invalid mode");
  if (!["strict", "standard", "research"].includes(b.profile)) return bad("invalid permission profile");
  const verifyCommands = Array.isArray(b.verifyCommands) ? b.verifyCommands.filter((c) => typeof c === "string" && c.trim()).map((c) => c.trim()) : [];
  const idemHeader = req.headers.get("idempotency-key");
  if (idemHeader) {
    const prior = await pool.query("SELECT execution_id, id, status FROM jobs WHERE idempotency_key = $1", [`api:${idemHeader.slice(0, 200)}`]);
    if (prior.rows[0]) return json({ id: prior.rows[0].execution_id, execution: { id: prior.rows[0].execution_id }, job: { id: prior.rows[0].id, status: prior.rows[0].status, duplicate: true } }, 200);
  }
  try {
    const id = await createExecution({ task: b.task.trim(), workspace: b.workspace, mode: b.mode, profile: b.profile, provider, model: b.model || undefined, retryLimit: b.retryLimit, tokenBudget: b.tokenBudget, verifyCommands, quirks: provider === "mock" && b.malformedFirst ? ["malformed_first_calls"] : undefined });
    const idem = req.headers.get("idempotency-key");
    const { job, duplicate } = await submitExecution(id, { idempotencyKey: idem ? `api:${idem.slice(0, 200)}` : undefined });
    return json({ id, execution: { id }, job: job && { id: job.id, status: job.status, duplicate } }, 202);
  } catch (e) {
    return bad(e.message, 500);
  }
}
