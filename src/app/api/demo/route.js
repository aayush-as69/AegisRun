import { json, bad, boot } from "@/lib/api.js";
import { createExecution, submitExecution } from "@/lib/harness/orchestrator.js";
import { DEMO_TASKS } from "@/lib/harness/fixtures.js";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// One-click demo workflows. "approval" reuses the repair task in assisted mode so every write waits for a human.
const FLOWS = {
  repo: { base: "repo-repair", label: "Autonomous repository repair" },
  approval: { base: "repo-repair", label: "Human-in-the-loop repair (assisted mode)", mode: "assisted", profile: "standard" },
  intel: { base: "intel-report", label: "Technical intelligence report (Crustdata + Olostep)" },
};

export async function GET() {
  return json({
    workflows: Object.entries(FLOWS).map(([key, f]) => {
      const t = DEMO_TASKS.find((d) => d.id === f.base);
      return { key, label: f.label, mode: f.mode || t.mode, workspace: t.workspace };
    }),
  });
}

export async function POST(req) {
  await boot();
  const { workflow } = await req.json().catch(() => ({}));
  const f = FLOWS[workflow];
  if (!f) return bad(`workflow must be one of: ${Object.keys(FLOWS).join(", ")}`);
  const t = DEMO_TASKS.find((d) => d.id === f.base);
  const id = await createExecution({ task: t.task, workspace: t.workspace, mode: f.mode || t.mode, profile: f.profile || t.profile, provider: "mock" });
  await submitExecution(id);
  return json({ id, execution: { id } }, 202);
}
