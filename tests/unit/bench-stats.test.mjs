// Benchmark statistics and reports: pure functions, checked against hand-computed values.
import test from "node:test";
import assert from "node:assert/strict";
import { wilson, stddev, mean, signTest, summarize, pairedComparison, analyseBatch, reportMarkdown, reportJson, MODES } from "../../src/lib/harness/bench-stats.js";

const close = (a, b, eps = 1e-3) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);
const run = (o) => ({ scenario: "s1", mode: "harness", completed: true, acceptancePassed: true, claimedSuccess: true, retries: 0, toolFailures: 0, verificationRuns: 1, unsafeBlocked: 0, recovered: false, durationMs: 100, tokens: 1000, costUsd: null, simulated: true, details: { trial: 0 }, ...o, acceptancePassed: o.completed ?? true });

test("Wilson interval matches reference values and stays inside [0, 1]", () => {
  const a = wilson(2, 4);
  close(a.low, 0.1500);
  close(a.high, 0.8500);
  const z = wilson(0, 10);
  assert.equal(z.low, 0);
  close(z.high, 0.2775);
  const f = wilson(10, 10);
  close(f.low, 0.7225);
  assert.equal(f.high, 1);
  assert.equal(wilson(0, 0), null);
});

test("standard deviation is the sample estimate and undefined for one sample", () => {
  close(stddev([2, 4, 4, 4, 5, 5, 7, 9]), 2.138);
  assert.equal(stddev([5]), null);
  assert.equal(mean([]), null);
});

test("exact sign test", () => {
  assert.equal(signTest(0, 0), 1);
  close(signTest(5, 0), 0.0625);
  close(signTest(8, 2), 0.1094);
  assert.equal(signTest(3, 3), 1);
});

test("summarize counts false claims, consistency across trials and refuses partial cost", () => {
  const rs = [
    run({ scenario: "a", details: { trial: 0 } }),
    run({ scenario: "a", details: { trial: 1 }, completed: false }), // claimed but failed: false claim
    run({ scenario: "b", details: { trial: 0 }, costUsd: 0.01 }),
    run({ scenario: "b", details: { trial: 1 }, durationMs: 300, retries: 1, recovered: true }),
  ];
  const s = summarize(rs);
  assert.equal(s.runs, 4);
  assert.equal(s.passed, 3);
  assert.equal(s.completionRate, 0.75);
  assert.equal(s.falseClaims, 1);
  assert.equal(s.allTrialsPassRate, 0.5); // a failed one trial, b passed both
  assert.equal(s.totalCostUsd, null); // only one run had a measured cost
  assert.equal(s.recoverySuccess, 1);
  assert.equal(s.latencyMs.mean, 150);
  assert.equal(summarize([]), null);
});

test("paired comparison matches scenario and trial, not run order", () => {
  const rs = [
    run({ mode: "agent", scenario: "a", completed: false }),
    run({ mode: "agent", scenario: "b", completed: true }),
    run({ mode: "agent", scenario: "c", completed: true }),
    run({ mode: "harness", scenario: "c", completed: false }),
    run({ mode: "harness", scenario: "b", completed: true }),
    run({ mode: "harness", scenario: "a", completed: true }),
    run({ mode: "harness", scenario: "z", completed: true }), // no partner: excluded
  ];
  const c = pairedComparison(rs, "agent", "harness");
  assert.deepEqual({ pairs: c.pairs, bWins: c.bWins, aWins: c.aWins, ties: c.ties }, { pairs: 3, bWins: 1, aWins: 1, ties: 1 });
});

test("analysis and reports label simulated results and only show modes that ran", () => {
  const scenarios = [{ id: "a", title: "A", category: "cat", description: "d", task: "t" }, { id: "unused", title: "U" }];
  const rs = [run({ mode: "standalone", scenario: "a", completed: false }), run({ mode: "harness", scenario: "a" })];
  const batch = { id: "batch_x", provider: "mock", model: "aegis-mock-1", modes: ["standalone", "harness", "agent"], environment: { gitCommit: "abc", fixturesHash: "f00" }, status: "completed" };
  const an = analyseBatch(batch, rs, scenarios);
  assert.deepEqual(an.modes.map((m) => m.id), ["standalone", "harness"]);
  assert.deepEqual(an.perScenario.map((s) => s.id), ["a"]);
  assert.ok(an.simulated && an.warnings.some((w) => /Simulated provider/.test(w)));
  assert.ok(an.warnings.some((w) => /Only 1 trial/.test(w)));
  const md = reportMarkdown(batch, rs, scenarios);
  assert.match(md, /SIMULATED RESULTS/);
  assert.match(md, /\| AegisRun harness \| 1 \| 100\.0% \(1\/1\)/);
  assert.match(md, /\| Single-shot model \| 1 \| 0\.0% \(0\/1\) .* \| 1 \(100\.0%\) \|/);
  assert.match(md, /--modes standalone,harness,agent --trials 1/);
  const js = reportJson(batch, rs, scenarios);
  assert.equal(js.format, "aegisrun-benchmark-report/1");
  assert.equal(js.runs.length, 2);
  assert.equal(js.scenarios.length, 1);
});

test("every non-standalone mode declares its ablations explicitly", () => {
  for (const [id, m] of Object.entries(MODES)) if (id !== "standalone") assert.ok(Array.isArray(m.ablations), id);
  assert.deepEqual(MODES.harness.ablations, []);
  assert.deepEqual(MODES.agent.ablations.sort(), ["recovery", "verification"]);
});

test("runs that failed because the provider was unavailable are excluded from every rate and counted", async () => {
  const { PROVIDER_UNAVAILABLE, infrastructureFailure } = await import("../../src/lib/harness/bench-stats.js");
  for (const m of ["HTTP 503: high demand", "circuit open for gemini:x", "HTTP 429: quota", "network error: fetch failed", "model unavailable for diagnosis"]) assert.match(m, PROVIDER_UNAVAILABLE, m);
  for (const m of ["HTTP 400: bad request", "acceptance gate failed", "edit failed: text not found"]) assert.doesNotMatch(m, PROVIDER_UNAVAILABLE, m);
  assert.equal(infrastructureFailure(false, "FAILED", ["HTTP 503"]), true);
  assert.equal(infrastructureFailure(true, "FAILED", ["HTTP 503"]), false, "a run that passed despite a transient error counts as a pass");
  assert.equal(infrastructureFailure(false, "COMPLETED", ["HTTP 503"]), false, "a completed run that fails the hidden suite is a real false claim");
  assert.equal(infrastructureFailure(false, "FAILED", []), false);
  const infra = (o) => run({ ...o, completed: false, claimedSuccess: false, details: { trial: 0, infrastructureFailure: "HTTP 503" } });
  const rs = [run({ scenario: "a" }), run({ scenario: "b", completed: false, claimedSuccess: false }), infra({ scenario: "c" })];
  const s = summarize(rs);
  assert.deepEqual([s.runs, s.passed, s.completionRate, s.infrastructureFailures], [2, 1, 0.5, 1]);
  const none = summarize([infra({ scenario: "a" })]);
  assert.deepEqual([none.runs, none.completionRate, none.infrastructureFailures], [0, null, 1]);
  const pc = pairedComparison([infra({ mode: "agent", scenario: "a" }), run({ mode: "harness", scenario: "a" })], "agent", "harness");
  assert.equal(pc, null, "a pair with an infrastructure failure is not compared");
  const an = analyseBatch({ id: "b", provider: "gemini", model: "m", modes: ["harness"] }, [infra({ scenario: "a" }), run({ scenario: "a", details: { trial: 1 } })], [{ id: "a", title: "A" }]);
  assert.ok(an.warnings.some((w) => /provider was unavailable/.test(w)));
});
