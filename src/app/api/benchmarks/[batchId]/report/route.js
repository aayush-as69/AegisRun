import { bad, guard, denied } from "../../../../../lib/api.js";
import { loadBatch } from "../../../../../lib/harness/benchmark.js";
import { reportJson, reportMarkdown } from "../../../../../lib/harness/bench-stats.js";
import { SCENARIOS } from "../../../../../lib/harness/fixtures.js";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// GET /api/benchmarks/:batchId/report?format=json|md — a reproducible report with every raw run row.
export async function GET(req, { params }) {
  const g = await guard(req, "read", { global: true });
  if (denied(g)) return g;
  const { batchId } = await params;
  const format = new URL(req.url).searchParams.get("format") || "json";
  if (!["json", "md"].includes(format)) return bad("format must be json or md");
  const loaded = await loadBatch(batchId);
  if (!loaded) return bad("batch not found", 404);
  const scenarios = Object.values(SCENARIOS);
  const name = `aegisrun-benchmark-${batchId}.${format}`;
  const headers = { "content-disposition": `attachment; filename="${name}"`, "cache-control": "no-store" };
  if (format === "md") return new Response(reportMarkdown(loaded.batch, loaded.runs, scenarios), { headers: { ...headers, "content-type": "text/markdown; charset=utf-8" } });
  return new Response(JSON.stringify(reportJson(loaded.batch, loaded.runs, scenarios), null, 2), { headers: { ...headers, "content-type": "application/json" } });
}
