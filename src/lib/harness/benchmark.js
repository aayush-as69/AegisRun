// Benchmark runner. Mode A = standalone single-shot model; Mode B = AegisRun harness. Same provider, same fixtures.
// Success is ONLY decided by a hidden acceptance suite executed in the sandbox; model claims are recorded but never counted.
import fs from "node:fs";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { db } from "../../db/index.js";
import { benchmarkRuns, executions, toolCalls, verifications, events } from "../../db/schema.js";
import { SCENARIOS, materialize } from "./fixtures.js";
import { getAdapter, defaultModelFor, listProviders } from "./adapters/index.js";
import { runSandboxed, ensurePythonDeps, resolveInWorkspace } from "./sandbox.js";
import { createExecution, driveExecution } from "./orchestrator.js";
import { estimateTokens, newId, log } from "./util.js";
import { aegisState } from "./events.js";

export function benchmarkState() {
  const st = aegisState();
  st.benchmark ||= { running: false, batchId: null, done: 0, total: 0, error: null };
  return st.benchmark;
}

async function acceptance(dir, scenario) {
  const adir = path.join(dir, ".aegis_acceptance");
  fs.mkdirSync(adir, { recursive: true });
  fs.writeFileSync(path.join(adir, "test_acceptance.py"), scenario.acceptance, "utf8");
  await ensurePythonDeps();
  const r = await runSandboxed({ argv: ["python", "-m", "pytest", "-q", "--no-header", "--tb=line", ".aegis_acceptance/test_acceptance.py"], cwd: dir, timeoutMs: 60000 });
  return { passed: r.exitCode === 0, output: `${r.stdout}\n${r.stderr}`.trim().slice(-800) };
}

function visiblePrompt(scenario) {
  // The one-shot prompt contains task + files, truncated to the scenario's token budget (alphabetical order).
  const entries = Object.entries(scenario.files).sort(([a], [b]) => a.localeCompare(b));
  let used = estimateTokens(scenario.task) + 50;
  const visible = {};
  for (const [p, c] of entries) {
    const t = estimateTokens(c) + estimateTokens(p);
    if (used + t > scenario.tokenBudget) break;
    visible[p] = c;
    used += t;
  }
  return { visible, promptTokens: used, truncated: Object.keys(visible).length < entries.length };
}

function cost(provider, usage) {
  const pin = Number(process.env.AEGIS_PRICE_IN_PER_MTOK);
  const pout = Number(process.env.AEGIS_PRICE_OUT_PER_MTOK);
  if (provider === "mock" || !pin || !pout) return null;
  return (usage.input * pin + usage.output * pout) / 1e6;
}

async function runStandalone(scenario, provider, model, batchId) {
  const id = newId("bench");
  const dir = materialize(id, `bench-${scenario.id}`);
  const adapter = getAdapter(provider, { model, quirks: scenario.quirks });
  const { visible, promptTokens, truncated } = visiblePrompt(scenario);
  const t0 = Date.now();
  let usage = { input: promptTokens, output: 0 };
  let toolFailures = 0;
  let claimed = false;
  let applied = 0;
  let note = "";
  try {
    const out = await adapter.standalone({ task: scenario.task, workspace: `bench-${scenario.id}`, visibleFiles: visible });
    usage = out.usage || usage;
    claimed = Boolean(out.data?.claim);
    const edits = out.data?.edits;
    if (!Array.isArray(edits)) {
      toolFailures++;
      note = "model output was not a valid edit list";
    } else {
      for (const ed of edits) {
        try {
          const { abs } = resolveInWorkspace(dir, ed.path);
          const src = fs.readFileSync(abs, "utf8");
          if (!src.includes(ed.find)) throw new Error("find text not present");
          fs.writeFileSync(abs, src.replace(ed.find, () => ed.replace), "utf8");
          applied++;
        } catch (e) {
          toolFailures++;
          note += `edit failed: ${e.message}; `;
        }
      }
    }
  } catch (e) {
    toolFailures++;
    note = `model error: ${e.message}`;
  }
  const durationMs = Date.now() - t0;
  const acc = await acceptance(dir, scenario);
  const row = {
    id: newId("brun"), batchId, scenario: scenario.id, mode: "standalone", provider, model, simulated: provider === "mock", completed: acc.passed, acceptancePassed: acc.passed, claimedSuccess: claimed,
    retries: 0, toolFailures, verificationRuns: 0, unsafeBlocked: 0, recovered: false, durationMs, tokens: (usage.input || 0) + (usage.output || 0), costUsd: cost(provider, usage), executionId: null,
    details: { appliedEdits: applied, promptTruncated: truncated, visibleFiles: Object.keys(visible).length, totalFiles: Object.keys(scenario.files).length, acceptanceOutput: acc.output, note },
  };
  await db.insert(benchmarkRuns).values(row);
  return row;
}

async function runHarness(scenario, provider, model, batchId) {
  const id = await createExecution({
    kind: "benchmark", task: scenario.task, workspace: `bench-${scenario.id}`, mode: "autonomous", profile: "standard", provider, model,
    retryLimit: 3, tokenBudget: scenario.tokenBudget, quirks: scenario.quirks, approvalTimeoutMs: 3000, backoffBaseMs: 20,
  });
  // Benchmarks drive the execution in-process (same engine as the worker) so the batch can await each result.
  await driveExecution(id);
  const ex = (await db.select().from(executions).where(eq(executions.id, id)).limit(1))[0];
  const calls = await db.select().from(toolCalls).where(eq(toolCalls.executionId, id));
  const vers = await db.select().from(verifications).where(eq(verifications.executionId, id));
  const compactions = (await db.select().from(events).where(and(eq(events.executionId, id), eq(events.type, "context.compacted")))).length;
  const acc = await acceptance(ex.runDir, scenario);
  const durationMs = ex.finishedAt && ex.startedAt ? ex.finishedAt.getTime() - ex.startedAt.getTime() : 0;
  const row = {
    id: newId("brun"), batchId, scenario: scenario.id, mode: "harness", provider, model, simulated: provider === "mock", completed: acc.passed, acceptancePassed: acc.passed, claimedSuccess: ex.status === "COMPLETED",
    retries: ex.retryCount, toolFailures: calls.filter((c) => c.status !== "ok" && !c.meta?.observation).length, verificationRuns: vers.length, unsafeBlocked: calls.filter((c) => c.status === "blocked" && c.errorClass === "permission_denied").length,
    recovered: ex.retryCount > 0 && acc.passed, durationMs, tokens: ex.tokensIn + ex.tokensOut, costUsd: cost(provider, { input: ex.tokensIn, output: ex.tokensOut }), executionId: id,
    details: { status: ex.status, compactions, invalidCalls: calls.filter((c) => c.decision === "invalid").length, acceptanceOutput: acc.output, error: ex.error },
  };
  await db.insert(benchmarkRuns).values(row);
  return row;
}

export async function runBenchmark({ scenarios, repeats = 1, provider = "mock", model } = {}) {
  const state = benchmarkState();
  if (state.running) throw new Error("a benchmark batch is already running");
  const p = listProviders().find((x) => x.id === provider);
  if (!p) throw new Error(`unknown provider '${provider}'`);
  if (!p.configured) throw new Error(`provider '${provider}' is not configured (missing API key)`);
  const list = (scenarios?.length ? scenarios : Object.keys(SCENARIOS)).filter((s) => SCENARIOS[s]);
  const reps = Math.min(Math.max(Number(repeats) || 1, 1), 5);
  const batchId = newId("batch");
  Object.assign(state, { running: true, batchId, done: 0, total: list.length * reps * 2, error: null });
  const mdl = model || defaultModelFor(provider);
  (async () => {
    try {
      for (let r = 0; r < reps; r++) {
        for (const sid of list) {
          const sc = SCENARIOS[sid];
          await runStandalone(sc, provider, mdl, batchId);
          state.done++;
          await runHarness(sc, provider, mdl, batchId);
          state.done++;
        }
      }
    } catch (e) {
      state.error = e.message;
      log("error", "benchmark.failed", { error: String(e.stack || e) });
    } finally {
      state.running = false;
    }
  })();
  return { batchId, total: state.total };
}
