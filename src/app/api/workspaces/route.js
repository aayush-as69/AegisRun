import { json } from "@/lib/api.js";
import { WORKSPACES, DEMO_TASKS } from "@/lib/harness/fixtures.js";

export const dynamic = "force-dynamic";

export async function GET() {
  return json({
    workspaces: Object.values(WORKSPACES).filter((w) => !w.benchmark).map((w) => ({ id: w.id, title: w.title, kind: w.kind, files: Object.keys(w.files).length })),
    demoTasks: DEMO_TASKS,
  });
}
