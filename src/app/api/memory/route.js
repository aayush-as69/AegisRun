import { desc, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { checkpoints, events, memories } from "@/db/schema";
import { json, bad, guard, denied } from "@/lib/api.js";
import { inScope } from "@/lib/harness/auth.js";
import { saveMemory, retrieveMemories } from "@/lib/harness/memory.js";
import { WORKSPACES } from "@/lib/harness/fixtures.js";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req) {
  const g = await guard(req, "read", { global: true });
  if (denied(g)) return g;
  const sp = new URL(req.url).searchParams;
  const workspace = sp.get("workspace");
  const query = sp.get("query");
  const counts = await db.select({ workspace: memories.workspace, n: sql`count(*)::int` }).from(memories).groupBy(memories.workspace);
  const rows = await db.select().from(memories).where(workspace ? eq(memories.workspace, workspace) : sql`true`).orderBy(desc(memories.createdAt)).limit(100);
  const cps = await db.select({ id: checkpoints.id, executionId: checkpoints.executionId, kind: checkpoints.kind, stepIdx: checkpoints.stepIdx, tokenCount: checkpoints.tokenCount, createdAt: checkpoints.createdAt }).from(checkpoints).orderBy(desc(checkpoints.createdAt)).limit(40);
  const compactions = (await db.select().from(events).where(eq(events.type, "context.compacted")).orderBy(desc(events.id)).limit(20)).map((e) => ({ executionId: e.executionId, ts: e.ts, ...e.payload }));
  const retrieved = query && workspace ? await retrieveMemories(workspace, query, { k: 5, maxTokens: 800 }) : null;
  return json({ workspaces: Object.values(WORKSPACES).filter((w) => !w.benchmark).map((w) => ({ id: w.id, title: w.title, memories: counts.find((c) => c.workspace === w.id)?.n || 0 })), memories: rows, checkpoints: cps, compactions, retrieved });
}

export async function POST(req) {
  const g = await guard(req, "memory:write");
  if (denied(g)) return g;
  const b = await req.json().catch(() => ({}));
  if (!WORKSPACES[b.workspace]) return bad("unknown workspace");
  if (!inScope(g.principal, b.workspace)) return bad(`forbidden: workspace '${b.workspace}' is outside this token's scope`, 403);
  if (typeof b.content !== "string" || b.content.trim().length < 3) return bad("content required");
  const kind = ["decision", "config", "issue", "validation", "task_summary", "repo_structure"].includes(b.kind) ? b.kind : "decision";
  return json(await saveMemory({ workspace: b.workspace, kind, content: b.content.trim(), tags: ["manual"], sourceExecution: null }), 201);
}

export async function DELETE(req) {
  const g = await guard(req, "memory:write", { global: true });
  if (denied(g)) return g;
  const sp = new URL(req.url).searchParams;
  if (sp.get("id")) await db.delete(memories).where(eq(memories.id, sp.get("id")));
  else if (sp.get("workspace")) await db.delete(memories).where(eq(memories.workspace, sp.get("workspace")));
  else return bad("id or workspace required");
  return json({ ok: true });
}
