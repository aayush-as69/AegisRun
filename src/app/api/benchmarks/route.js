import { json, bad, guard, denied } from "@/lib/api.js";
import { benchmarkSummary } from "@/lib/harness/metrics.js";
import { runBenchmark } from "@/lib/harness/benchmark.js";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req) {
  const g = await guard(req, "read", { global: true });
  if (denied(g)) return g;
  return json(await benchmarkSummary(new URL(req.url).searchParams.get("batch") || undefined));
}

export async function POST(req) {
  const g = await guard(req, "benchmarks:run", { global: true });
  if (denied(g)) return g;
  const b = await req.json().catch(() => ({}));
  if (typeof b.provider !== "string" || !b.provider) return bad("provider is required (use 'mock' explicitly for the simulated provider)");
  try {
    return json(await runBenchmark({ scenarios: b.scenarios, repeats: b.repeats, provider: b.provider, model: b.model }), 202);
  } catch (e) {
    return bad(e.message, 409);
  }
}
