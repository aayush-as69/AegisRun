import { json, guard, denied } from "@/lib/api.js";
import { listToolManifests, loadPlugins } from "@/lib/harness/tool-registry.js";
import { getMcpManager } from "@/lib/harness/mcp.js";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Tool registry: every tool's manifest, plus MCP server status (GET ?health=1 pings running servers). */
export async function GET(req) {
  const g = await guard(req, "read");
  if (denied(g)) return g;
  const plugins = await loadPlugins().catch((e) => ({ loaded: [], errors: [{ file: "*", error: e.message }] }));
  let mcp = null;
  try {
    const m = await getMcpManager();
    if (m) mcp = { servers: m.describe(), ...(new URL(req.url).searchParams.get("health") ? { health: await m.health() } : {}) };
  } catch (e) {
    mcp = { error: e.message };
  }
  return json({ tools: listToolManifests(), plugins: plugins.errors.length ? { errors: plugins.errors } : undefined, mcp });
}
