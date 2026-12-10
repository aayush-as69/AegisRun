import { json, bad } from "@/lib/api.js";
import { benchmarkSummary } from "@/lib/harness/metrics.js";
import { runBenchmark } from "@/lib/harness/benchmark.js";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req) {
  return json(await benchmarkSummary(new URL(req.url).searchParams.get("batch") || undefined));
}

export async function POST(req) {
  const b = await req.json().catch(() => ({}));
  try {
    return json(await runBenchmark({ scenarios: b.scenarios, repeats: b.repeats, provider: b.provider || "mock", model: b.model }), 202);
  } catch (e) {
    return bad(e.message, 409);
  }
}
