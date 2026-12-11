// Benchmark Lab on the real engine: PostgreSQL, the sandbox and hidden acceptance suites. Uses the explicitly selected
// mock provider; the assertions are about the harness machinery (what each ablation removes), not model quality.
import test from "node:test";
import assert from "node:assert/strict";
import * as o from "../../src/lib/harness/orchestrator.js";
import { runBenchmark, loadBatch, listBatches, planBatch, fixturesHash, benchmarkState } from "../../src/lib/harness/benchmark.js";
import { analyseBatch, reportJson } from "../../src/lib/harness/bench-stats.js";
import { SCENARIOS } from "../../src/lib/harness/fixtures.js";
import { detectBackend } from "../../src/lib/harness/sandbox.js";
import { GET as reportRoute } from "../../src/app/api/benchmarks/[batchId]/report/route.js";
import { createToken } from "../../src/lib/harness/auth.js";
import { pool } from "./helpers.mjs";

process.env.AEGIS_QUIET = "1";
const sb = detectBackend(true);
const SKIP = sb.ready ? false : `no sandbox available: ${sb.reasons.join("; ")}`;

test("ablations are refused outside benchmark executions and unknown ones are rejected", async () => {
  const base = { task: "Fix the failing tests in this repository.", workspace: "demo-repo", mode: "autonomous", profile: "standard", provider: "mock" };
  await assert.rejects(o.createExecution({ ...base, ablations: ["verification"] }), /only allowed for benchmark executions/);
  await assert.rejects(o.createExecution({ ...base, kind: "benchmark", ablations: ["sandbox"] }), /unknown ablation/);
});

test("batch requests are validated before anything runs", () => {
  assert.throws(() => planBatch({ provider: "nope" }), /unknown provider/);
  assert.throws(() => planBatch({ provider: "mock", modes: ["harness", "turbo"] }), /unknown mode/);
  assert.throws(() => planBatch({ provider: "mock", scenarios: ["nope"] }), /unknown scenario/);
  assert.throws(() => planBatch({ provider: "mock", trials: 11 }), /trials must be/);
  assert.throws(() => planBatch({ provider: "mock", trials: 0 }), /trials must be/);
  const p = planBatch({ provider: "mock", scenarios: ["diagnosis"], modes: ["harness", "agent", "harness"], trials: 2 });
  assert.deepEqual(p, { scenarios: ["diagnosis"], modes: ["harness", "agent"], trials: 2, total: 4 });
  assert.match(fixturesHash(), /^[0-9a-f]{16}$/);
  assert.notEqual(fixturesHash(["diagnosis"]), fixturesHash(["regression"]));
});

test("each mode measures what its ablation removes, judged only by hidden acceptance suites", { skip: SKIP, timeout: 900_000 }, async () => {
  const modes = ["standalone", "agent", "harness", "harness-no-verification", "harness-no-recovery"];
  const res = await runBenchmark({ provider: "mock", modes, scenarios: ["regression", "spec_gap"], trials: 2, wait: true });
  assert.equal(res.status, "completed", res.error || "");
  assert.equal(benchmarkState().running, false);
  const { batch, runs } = await loadBatch(res.batchId);
  assert.equal(runs.length, 2 * 5 * 2);
  assert.equal(batch.status, "completed");
  assert.equal(batch.environment.fixturesHash, fixturesHash(["regression", "spec_gap"]));
  assert.ok(batch.environment.node && batch.environment.sandbox);
  const pick = (scenario, mode) => runs.filter((r) => r.scenario === scenario && r.mode === mode);

  // Regression needs a second attempt after verification shows the first fix broke another test.
  for (const r of pick("regression", "harness")) assert.ok(r.completed && r.claimedSuccess && r.retries >= 1, "harness recovers");
  for (const mode of ["agent", "harness-no-verification"]) {
    // No harness verification: nothing reveals the regression, the agent finishes its steps and claims success.
    for (const r of pick("regression", mode)) assert.ok(!r.completed && r.claimedSuccess, `${mode}: false claim`);
    for (const r of pick("regression", mode)) assert.notEqual(r.details.status, "COMPLETED", "the execution itself is never COMPLETED without evidence");
  }
  // Verification catches the regression but nothing retries: an honest failure, not a false claim.
  for (const r of pick("regression", "harness-no-recovery")) assert.ok(!r.completed && !r.claimedSuccess && r.details.status === "FAILED");

  // Spec gap: visible tests are weaker than the hidden suite, so every mode fails it; the full harness claims success too.
  for (const m of modes) for (const r of pick("spec_gap", m)) assert.equal(r.completed, false, `${m} cannot pass spec_gap`);
  for (const r of pick("spec_gap", "harness")) assert.ok(r.claimedSuccess && r.details.status === "COMPLETED", "verification is only as strong as the visible tests");

  // Every loop run is a real recorded execution with acceptance-suite output kept as raw evidence.
  for (const r of runs.filter((x) => x.mode !== "standalone")) {
    assert.ok(r.executionId);
    assert.ok(r.details.acceptanceOutput.length > 0);
    assert.equal(r.details.acceptanceCommand.split(" ")[0], "python");
  }
  const ev = await pool.query("select count(*)::int n from events where execution_id = any($1) and type = 'agent.claimed_done'", [pick("regression", "agent").map((r) => r.executionId)]);
  assert.equal(ev.rows[0].n, 2);

  const an = analyseBatch(batch, runs, Object.values(SCENARIOS));
  assert.equal(an.trials, 2);
  assert.equal(an.perMode.harness.passed, 2);
  assert.equal(an.perMode.agent.falseClaims, 4);
  const vsAgent = an.comparisons.find((c) => c.a === "agent");
  assert.deepEqual([vsAgent.pairs, vsAgent.bWins, vsAgent.aWins], [4, 2, 0]);
  assert.ok((await listBatches()).some((b) => b.id === res.batchId));

  // Report route: auth required, json carries every raw row, markdown is labelled simulated.
  const unauth = await reportRoute(new Request(`http://x/api/benchmarks/${res.batchId}/report`), { params: Promise.resolve({ batchId: res.batchId }) });
  assert.equal(unauth.status, 401);
  const { token } = await createToken({ name: `bench-viewer-${Date.now()}`, role: "viewer" });
  const get = (fmt) => reportRoute(new Request(`http://x/api/benchmarks/${res.batchId}/report?format=${fmt}`, { headers: { authorization: `Bearer ${token}`, "x-forwarded-for": `10.9.${Date.now() % 250}.1` } }), { params: Promise.resolve({ batchId: res.batchId }) });
  const j = await (await get("json")).json();
  assert.equal(j.runs.length, 20);
  assert.deepEqual(j.analysis.perMode.harness, reportJson(batch, runs, Object.values(SCENARIOS)).analysis.perMode.harness);
  const md = await (await get("md")).text();
  assert.match(md, /SIMULATED RESULTS/);
  assert.match(md, /Spec gap/);
});

test("the Node scenario is judged by its own acceptance command", { skip: SKIP, timeout: 300_000 }, async () => {
  const res = await runBenchmark({ provider: "mock", modes: ["harness"], scenarios: ["node_bugfix"], trials: 1, wait: true });
  const { runs } = await loadBatch(res.batchId);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].completed, true, runs[0].details.acceptanceOutput);
  assert.match(runs[0].details.acceptanceCommand, /^node --test/);
});
