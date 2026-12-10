import { json, guard, denied } from "@/lib/api.js";
import { inScope } from "@/lib/harness/auth.js";
import { WORKSPACES, DEMO_TASKS } from "@/lib/harness/fixtures.js";

export const dynamic = "force-dynamic";

export async function GET(req) {
  const g = await guard(req, "read");
  if (denied(g)) return g;
  return json({
    workspaces: Object.values(WORKSPACES).filter((w) => !w.benchmark && inScope(g.principal, w.id)).map((w) => ({ id: w.id, title: w.title, kind: w.kind, files: Object.keys(w.files).length })),
    demoTasks: DEMO_TASKS.filter((t) => inScope(g.principal, t.workspace)),
  });
}
