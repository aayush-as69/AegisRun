// Benchmark runner. Modes (see bench-stats.js): a single-shot model, a basic tool-calling agent (the same loop with
// harness verification and recovery switched off), the full AegisRun harness, and single-guarantee ablations.
// Same provider, same model, same fixtures for every mode. Success is ONLY decided by a hidden acceptance suite
// executed in the sandbox; model claims are recorded but never counted.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { desc, eq } from "drizzle-orm";
import { db } from "../../db/index.js";
import { benchmarkRuns, benchmarkBatches, executions, toolCalls, verifications, events } from "../../db/schema.js";
import { SCENARIOS, materialize } from "./fixtures.js";
import { defaultModelFor, listProviders } from "./adapters/index.js";
import { buildModelClient } from "./adapters/resilience.js";
import { runSandboxed, ensurePythonDeps, resolveInWorkspace, detectBackend } from "./sandbox.js";
import { createExecution, driveExecution } from "./orchestrator.js";
import { estimateTokens, newId, log } from "./util.js";
import { aegisState } from "./events.js";
import { MODES, DEFAULT_MODES, PROVIDER_UNAVAILABLE, infrastructureFailure } from "./bench-stats.js";

export const MAX_TRIALS = 10;

export function benchmarkState() {
  const st = aegisState();
  st.benchmark ||= { running: false, batchId: null, done: 0, total: 0, error: null };
  return st.benchmark;
}

async function acceptance(dir, scenario) {
  const adir = path.join(dir, ".aegis_acceptance");
  fs.mkdirSync(adir, { recursive: true });
  // A string is a pytest file; an object names its own file and command (other ecosystems).
  const spec = typeof scenario.acceptance === "string"
    ? { file: "test_acceptance.py", content: scenario.acceptance, argv: ["python", "-m", "pytest", "-q", "--no-header", "--tb=line", ".aegis_acceptance/test_acceptance.py"] }
    : scenario.acceptance;
  fs.writeFileSync(path.join(adir, spec.file), spec.content, "utf8");
  if (spec.argv[0] === "python") await ensurePythonDeps();
  const r = await runSandboxed({ argv: spec.argv, cwd: dir, timeoutMs: 120000 });
  return { passed: r.exitCode === 0, exitCode: r.exitCode, command: spec.argv.join(" "), output: `${r.stdout}\n${r.stderr}`.trim().slice(-2000) };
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

async function runStandalone(scenario, provider, model, batchId, trial) {
  const id = newId("bench");
  const dir = materialize(id, `bench-${scenario.id}`);
  // Same resilient client as the loop modes (retries, Retry-After, circuit breaker), so a transient provider error
  // (e.g. HTTP 503 "high demand") is retried here too instead of being scored as the model failing the task.
  const adapter = buildModelClient({ provider, model }, { adapterOptions: { quirks: scenario.quirks } });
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
    details: { trial, ...(!acc.passed && PROVIDER_UNAVAILABLE.test(note) ? { infrastructureFailure: note.replace(/\s+/g, " ").slice(0, 200) } : {}), appliedEdits: applied, promptTruncated: truncated, visibleFiles: Object.keys(visible).length, totalFiles: Object.keys(scenario.files).length, acceptanceCommand: acc.command, acceptanceExitCode: acc.exitCode, acceptanceOutput: acc.output, note },
  };
  await db.insert(benchmarkRuns).values(row);
  return row;
}

async function runLoop(scenario, provider, model, batchId, trial, mode) {
  const ablations = MODES[mode].ablations;
  const id = await createExecution({
    kind: "benchmark", task: scenario.task, workspace: `bench-${scenario.id}`, mode: "autonomous", profile: "standard", provider, model,
    retryLimit: 3, tokenBudget: scenario.tokenBudget, quirks: scenario.quirks, approvalTimeoutMs: 3000, backoffBaseMs: 20, ablations,
  });
  // Benchmarks drive the execution in-process (same engine as the worker) so the batch can await each result.
  await driveExecution(id);
  const ex = (await db.select().from(executions).where(eq(executions.id, id)).limit(1))[0];
  const calls = await db.select().from(toolCalls).where(eq(toolCalls.executionId, id));
  const vers = await db.select().from(verifications).where(eq(verifications.executionId, id));
  const evRows = await db.select({ type: events.type, payload: events.payload }).from(events).where(eq(events.executionId, id));
  const evTypes = evRows.map((e) => e.type);
  const providerErrors = evRows.filter((e) => e.type === "model.error" && PROVIDER_UNAVAILABLE.test(String(e.payload?.error || ""))).map((e) => String(e.payload.error));
  const compactions = evTypes.filter((t) => t === "context.compacted").length;
  // What a user would be told: the harness's verdict, or (without harness verification) the agent finishing its steps.
  const claimed = ex.status === "COMPLETED" || (ablations.includes("verification") && evTypes.includes("agent.claimed_done"));
  const acc = await acceptance(ex.runDir, scenario);
  const durationMs = ex.finishedAt && ex.startedAt ? ex.finishedAt.getTime() - ex.startedAt.getTime() : 0;
  const row = {
    id: newId("brun"), batchId, scenario: scenario.id, mode, provider, model, simulated: provider === "mock", completed: acc.passed, acceptancePassed: acc.passed, claimedSuccess: claimed,
    retries: ex.retryCount, toolFailures: calls.filter((c) => c.status !== "ok" && !c.meta?.observation).length, verificationRuns: vers.length, unsafeBlocked: calls.filter((c) => c.status === "blocked" && c.errorClass === "permission_denied").length,
    recovered: ex.retryCount > 0 && acc.passed, durationMs, tokens: ex.tokensIn + ex.tokensOut, costUsd: cost(provider, { input: ex.tokensIn, output: ex.tokensOut }), executionId: id,
    details: { trial, ablations, status: ex.status, ...(infrastructureFailure(acc.passed, ex.status, providerErrors) ? { infrastructureFailure: providerErrors[0].replace(/\s+/g, " ").slice(0, 200), providerErrors: providerErrors.length } : {}), compactions, invalidCalls: calls.filter((c) => c.decision === "invalid").length, toolCalls: calls.length, acceptanceCommand: acc.command, acceptanceExitCode: acc.exitCode, acceptanceOutput: acc.output, error: ex.error },
  };
  await db.insert(benchmarkRuns).values(row);
  return row;
}

/** Hash of everything that decides a scenario's outcome (files, task, acceptance suite, scripted repairs), for reproducibility. */
export function fixturesHash(ids = Object.keys(SCENARIOS)) {
  const h = crypto.createHash("sha256");
  for (const id of [...ids].sort()) {
    const s = SCENARIOS[id];
    h.update(JSON.stringify({ id, task: s.task, files: s.files, acceptance: s.acceptance, kb: s.kb, quirks: s.quirks, tokenBudget: s.tokenBudget }));
  }
  return h.digest("hex").slice(0, 16);
}

function environment(scenarios) {
  const git = (args) => {
    const r = spawnSync("git", ["-c", "core.fsmonitor=false", "-C", process.cwd(), ...args], { encoding: "utf8", timeout: 5000 });
    return r.status === 0 ? r.stdout.trim() : null;
  };
  let version = null;
  try {
    version = JSON.parse(fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8")).version;
  } catch {
    /* not run from the repo root */
  }
  const commit = git(["rev-parse", "HEAD"]);
  return {
    aegisrunVersion: version, gitCommit: commit, gitDirty: commit ? Boolean(git(["status", "--porcelain", "--untracked-files=no"])) : null,
    fixturesHash: fixturesHash(scenarios), node: process.version, platform: `${process.platform}-${process.arch}`, sandbox: detectBackend().backend || "unavailable",
  };
}

/** Validates a batch request; throws with a message fit for an HTTP 400/409. */
export function planBatch({ scenarios, trials, repeats, modes, provider } = {}) {
  const p = listProviders().find((x) => x.id === provider);
  if (!p) throw new Error(`unknown provider '${provider}'`);
  if (!p.configured) throw new Error(`provider '${provider}' is not configured (missing API key)`);
  const wanted = scenarios?.length ? scenarios : Object.keys(SCENARIOS);
  const unknownS = wanted.filter((s) => !SCENARIOS[s]);
  if (unknownS.length) throw new Error(`unknown scenario(s): ${unknownS.join(", ")}`);
  const ms = modes?.length ? [...new Set(modes)] : DEFAULT_MODES;
  const unknownM = ms.filter((m) => !MODES[m]);
  if (unknownM.length) throw new Error(`unknown mode(s): ${unknownM.join(", ")} (known: ${Object.keys(MODES).join(", ")})`);
  const n = Number(trials ?? repeats ?? 1);
  if (!Number.isInteger(n) || n < 1 || n > MAX_TRIALS) throw new Error(`trials must be an integer from 1 to ${MAX_TRIALS}`);
  return { scenarios: wanted, modes: ms, trials: n, total: wanted.length * ms.length * n };
}

/**
 * Runs a batch. Order: for each trial, each scenario, each mode — so a slow drift (a provider getting slower, a cache
 * warming) spreads over all modes instead of favouring whichever ran first. Resolves once the batch row is recorded;
 * `wait: true` also waits for every run (CLI, tests).
 */
export async function runBenchmark({ scenarios, repeats, trials, modes, provider = "mock", model, createdBy = null, wait = false } = {}) {
  const state = benchmarkState();
  if (state.running) throw new Error("a benchmark batch is already running");
  const plan = planBatch({ scenarios, trials, repeats, modes, provider });
  const batchId = newId("batch");
  const mdl = model || defaultModelFor(provider);
  Object.assign(state, { running: true, batchId, done: 0, total: plan.total, error: null });
  try {
    await db.insert(benchmarkBatches).values({ id: batchId, provider, model: mdl, simulated: provider === "mock", modes: plan.modes, scenarios: plan.scenarios, trials: plan.trials, environment: environment(plan.scenarios), status: "running", totalRuns: plan.total, createdBy });
  } catch (e) {
    state.running = false;
    throw e;
  }
  const work = (async () => {
    let status = "completed";
    let error = null;
    try {
      for (let t = 0; t < plan.trials; t++) {
        for (const sid of plan.scenarios) {
          for (const mode of plan.modes) {
            const sc = SCENARIOS[sid];
            if (mode === "standalone") await runStandalone(sc, provider, mdl, batchId, t);
            else await runLoop(sc, provider, mdl, batchId, t, mode);
            state.done++;
          }
        }
      }
    } catch (e) {
      status = "failed";
      error = e.message;
      state.error = e.message;
      log("error", "benchmark.failed", { batchId, error: String(e.stack || e) });
    } finally {
      await db.update(benchmarkBatches).set({ status, error, finishedAt: new Date() }).where(eq(benchmarkBatches.id, batchId)).catch(() => {});
      state.running = false;
    }
    return { batchId, status, error };
  })();
  if (wait) return work;
  return { batchId, total: plan.total, modes: plan.modes, trials: plan.trials };
}

/** A batch row still "running" with no live runner in this process was interrupted (server restart). */
export function effectiveStatus(batch) {
  const st = benchmarkState();
  if (batch.status === "running" && !(st.running && st.batchId === batch.id)) return "interrupted";
  return batch.status;
}

export async function loadBatch(batchId) {
  const b = (await db.select().from(benchmarkBatches).where(eq(benchmarkBatches.id, batchId)).limit(1))[0] || null;
  const runs = await db.select().from(benchmarkRuns).where(eq(benchmarkRuns.batchId, batchId)).orderBy(benchmarkRuns.createdAt);
  if (!b && !runs.length) return null;
  // Batches from before batch rows existed: reconstruct what can be known from the runs alone.
  const batch = b
    ? { ...b, status: effectiveStatus(b), createdAt: b.createdAt.toISOString(), finishedAt: b.finishedAt?.toISOString() || null }
    : { id: batchId, provider: runs[0].provider, model: runs[0].model, simulated: runs[0].simulated, modes: [...new Set(runs.map((r) => r.mode))], scenarios: [...new Set(runs.map((r) => r.scenario))], trials: null, environment: {}, status: "legacy", createdAt: runs[0].createdAt.toISOString() };
  return { batch, runs };
}

export async function listBatches(limit = 50) {
  const rows = await db.select().from(benchmarkBatches).orderBy(desc(benchmarkBatches.createdAt)).limit(limit);
  return rows.map((b) => ({ ...b, status: effectiveStatus(b) }));
}
