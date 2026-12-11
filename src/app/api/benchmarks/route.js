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
    const list = (x) => (Array.isArray(x) ? x.filter((v) => typeof v === "string") : undefined);
    return json(await runBenchmark({ scenarios: list(b.scenarios), modes: list(b.modes), trials: b.trials ?? b.repeats, provider: b.provider, model: typeof b.model === "string" ? b.model : undefined, createdBy: g.principal.id }), 202);
  } catch (e) {
    return bad(e.message, /already running/.test(e.message) ? 409 : 400);
  }
}
