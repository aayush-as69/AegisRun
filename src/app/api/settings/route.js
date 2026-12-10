import { json, guard, denied } from "@/lib/api.js";
import { authConfig } from "@/lib/harness/auth.js";
import { listProviders } from "@/lib/harness/adapters/index.js";
import { crustdataStatus } from "@/lib/harness/integrations/crustdata.js";
import { olostepStatus } from "@/lib/harness/integrations/olostep.js";
import { toolRegistryView, PROFILES, MODES } from "@/lib/harness/tools.js";
import { sandboxStatus } from "@/lib/harness/sandbox.js";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// Never returns secret values: only whether they are configured.
export async function GET(req) {
  const g = await guard(req, "read");
  if (denied(g)) return g;
  return json({
    principal: { id: g.principal.id, name: g.principal.name, role: g.principal.role, workspaces: g.principal.workspaces },
    auth: authConfig(),
    providers: listProviders(),
    integrations: { crustdata: crustdataStatus(), olostep: olostepStatus(), mode: process.env.AEGIS_INTEGRATION_MODE || "auto" },
    tools: toolRegistryView(),
    profiles: PROFILES,
    modes: MODES,
    sandbox: { ...sandboxStatus(), limits: { commandTimeoutMs: "per tool (5s–90s)", maxOutputChars: 12000, memoryMb: 1024, cpuSeconds: 60, network: "disabled by default; separate net:external permission" } },
    retryPolicy: { defaultRetryLimit: 3, maxRetryLimit: 8, backoff: "exponential (150ms base, x4 for infrastructure failures, capped at 5s)", noRetryFor: ["permission_denied"], repeatedFailureDetection: "identical failure signature stops execution" },
    riskLevels: { LOW: "Read-only workspace inspection and sandboxed validation", MEDIUM: "Creating or modifying files inside the workspace", HIGH: "Deleting files, modifying configuration, executing network requests (approval required)", CRITICAL: "Production deployment, destructive DB operations, irreversible external actions (approval required; no tool currently exposes these)" },
  });
}
