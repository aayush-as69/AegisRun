// AegisRun orchestrator: owns the state machine, planning, tool authorization, approvals, verification and recovery.
// The model only proposes plans/actions/diagnoses. Every transition below is made by this file.
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "../../db/index.js";
import { approvals, executions, stateTransitions, steps as stepsTable, toolCalls, verifications } from "../../db/schema.js";
import { emit, aegisState, listEvents } from "./events.js";
import { newId, sleep, truncate, log, estimateTokens } from "./util.js";
import { classify, templatePlan, validatePlan } from "./plan.js";
import { TOOLS, validateArgs, decide, executeTool, hashAction, affectedFiles, consequencesOf, assessRisk, actionEffect, bypassCheck } from "./tools.js";
import { getAdapter, defaultModelFor } from "./adapters/index.js";
import { buildModelClient, normaliseModelConfig } from "./adapters/resilience.js";
import { ContextWindow, retrieveMemories, saveCheckpoint, latestCheckpoint, saveMemory } from "./memory.js";
import { runVerification, verifyEvidence, failureSignature } from "./verify.js";
import { materialize, WORKSPACES } from "./fixtures.js";
import { buildReport } from "./report.js";
import { TERMINAL, ACTIVE, assertTransition, normalizeState } from "./state-machine.js";
import { detectBackend, sandboxUnavailableError, runSandboxed } from "./sandbox.js";
import { createVault, vaultDirFor, readOnlyMountsFor } from "./protected.js";
import { acceptanceGate } from "./acceptance.js";
import { contextProfile } from "./context-inspect.js";
import { toolsForStep, compactTool, fullTool, stepContract, TOOL_SCOPE_NOTE } from "./context-policy.js";
import * as queue from "./queue.js";
import fs from "node:fs";
import path from "node:path";
import { importDirectory } from "./workspace-import.js";
import { snapshotWorkspace, restoreWorkspace, cloneForFork, workspaceDigest } from "./snapshot.js";
import { detectEcosystems, installPlan } from "./ecosystems.js";
import { cloneGitHub } from "./gitflow.js";
import { catalogFor, toolManifest, loadPlugins, checkOutput, offerableTools } from "./tool-registry.js";
import { getMcpManager, loadMcpConfig } from "./mcp.js";

const GITHUB_RE = /^(github:|https:\/\/github\.com\/)/;
import { checkpoints as checkpointsTable } from "../../db/schema.js";

const MAX_STEP_ACTIONS = 14;
const MAX_CONSECUTIVE_FAILURES = 5;

class Cancelled extends Error {}
/** Thrown when the execution must stop running on this worker without a terminal state (pause, lost lease). */
class Suspended extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}
class BudgetExceeded extends Error {}

// ------------------------------------------------------------------ persistence helpers
export const getExecution = async (id) => (await db.select().from(executions).where(eq(executions.id, id)).limit(1))[0] || null;
const patchExec = (id, patch) => db.update(executions).set(patch).where(eq(executions.id, id));
const getSteps = (id) => db.select().from(stepsTable).where(eq(stepsTable.executionId, id)).orderBy(asc(stepsTable.idx));

/**
 * All state transitions go through here. Illegal transitions throw (see state-machine.js). Each transition is persisted
 * to state_transitions with its reason and actor, and recorded in the hash-chained event log.
 * The UPDATE is conditional on the status we read, so two writers cannot both move the same execution.
 */
export async function transition(id, to, extra = {}) {
  const { reason = "", actor = "harness", ...patch } = extra;
  const ex = await getExecution(id);
  if (!ex) throw new Error("execution not found");
  const from = normalizeState(ex.status);
  if (from === to) return ex;
  assertTransition(from, to);
  const res = await db
    .update(executions)
    .set({ status: to, ...patch, ...(TERMINAL.has(to) ? { finishedAt: new Date() } : {}) })
    .where(and(eq(executions.id, id), eq(executions.status, ex.status)))
    .returning({ id: executions.id });
  if (!res.length) throw new Error(`concurrent state change on ${id}: expected ${ex.status}`);
  await db.insert(stateTransitions).values({ executionId: id, fromState: from, toState: to, reason: String(reason).slice(0, 1000), actor });
  await emit(id, "state.changed", { from, to, status: to, reason, actor });
  return ex;
}

export async function transitionsFor(id) {
  return db.select().from(stateTransitions).where(eq(stateTransitions.executionId, id)).orderBy(asc(stateTransitions.id));
}

// ------------------------------------------------------------------ creation / control
export const ABLATIONS = ["verification", "recovery"];
const ablated = (run, what) => Boolean(run.cfg.ablations?.includes(what));

export async function createExecution(input) {
  const id = newId("exec");
  // Either a registered workspace (HTTP API) or, from the local CLI/SDK only, a directory on this machine.
  let imported = null;
  if (input.sourceDir && GITHUB_RE.test(input.sourceDir)) {
    const gh = cloneGitHub(input.sourceDir);
    try {
      imported = { ...importDirectory(id, gh.dir), github: { url: gh.url, commit: gh.commit, ref: gh.ref } };
      imported.source = null; // nothing local to apply back to
    } finally {
      fs.rmSync(gh.dir, { recursive: true, force: true });
    }
    input = { ...input, workspace: `github:${gh.owner}/${gh.repo}` };
  } else if (input.sourceDir) {
    imported = importDirectory(id, input.sourceDir);
    input = { ...input, workspace: `local:${path.basename(imported.source)}` };
  } else if (!WORKSPACES[input.workspace]) throw new Error(`workspace '${input.workspace}' is not an authorized workspace`);
  // No silent default: the caller must choose a provider. "mock" is accepted only when asked for explicitly.
  if (!input.provider) throw new Error("provider is required (explicitly pass 'mock' for the simulated test provider)");
  const provider = input.provider;
  const mode = ["observe", "assisted", "autonomous"].includes(input.mode) ? input.mode : "assisted";
  const profile = ["strict", "standard", "research"].includes(input.profile) ? input.profile : "standard";
  // Ablations switch off one harness guarantee to measure what it contributes. Benchmark executions only: a normal
  // execution can never run without verification or recovery, whatever the caller asks for.
  const ablations = [...new Set(input.ablations || [])];
  if (ablations.length) {
    if (input.kind !== "benchmark") throw new Error("ablations are only allowed for benchmark executions");
    const unknown = ablations.filter((a) => !ABLATIONS.includes(a));
    if (unknown.length) throw new Error(`unknown ablation(s): ${unknown.join(", ")} (known: ${ABLATIONS.join(", ")})`);
  }
  const runDir = imported ? imported.dir : materialize(id, input.workspace);
  const config = {
    ...(ablations.length ? { ablations } : {}),
    retryLimit: Math.min(Math.max(Number(input.retryLimit ?? 3), 0), 8),
    tokenBudget: Math.min(Math.max(Number(input.tokenBudget ?? 6000), 800), 200000),
    verifyCommands: (input.verifyCommands || []).slice(0, 5),
    approvalTimeoutMs: input.approvalTimeoutMs ?? 30 * 60 * 1000,
    backoffBaseMs: input.backoffBaseMs ?? 150,
    adapterOptions: { quirks: input.quirks || [], ...(input.adapterOptions || {}) },
    // Hard cap on model tokens (in + out) for the whole execution. Exceeding it ends the run in BUDGET_EXCEEDED.
    maxTotalTokens: Math.min(Math.max(Number(input.maxTotalTokens ?? 400000), 1000), 10_000_000),
    // Explicit fallbacks and per-role routing (validated now so a bad config fails at creation, not mid-run).
    ...(() => {
      const m = normaliseModelConfig({ provider, model: input.model, fallbacks: input.fallbacks, routing: input.routing });
      return { fallbacks: m.fallbacks, routing: m.routing };
    })(),
    protectedPaths: (input.protectedPaths || []).filter((p) => typeof p === "string" && p && !p.includes("..") && !p.startsWith("/")).slice(0, 50),
    requiredValidators: (input.requiredValidators || []).filter((t) => typeof t === "string").slice(0, 10),
    // Harness-owned dependency installation (network enabled, lifecycle scripts disabled). Off unless asked for.
    install: Boolean(input.install),
    // MCP servers whose tools this execution may use (explicit opt-in per execution; servers are registered by operators).
    mcpServers: (() => {
      const want = [...new Set((input.mcpServers || []).filter((x) => typeof x === "string"))];
      if (!want.length) return [];
      const known = Object.keys(loadMcpConfig().servers);
      const unknown = want.filter((w) => !known.includes(w));
      if (unknown.length) throw new Error(`MCP server(s) not registered: ${unknown.join(", ")}${known.length ? ` (registered: ${known.join(", ")})` : " (no AEGIS_MCP_CONFIG)"}`);
      return want;
    })(),
    verifyTimeoutMs: input.verifyTimeoutMs ? Math.min(Math.max(Number(input.verifyTimeoutMs), 10_000), 1_800_000) : undefined,
    ...(imported ? { importedFrom: { path: imported.source, ...(imported.github ? { github: imported.github } : {}), files: imported.files, bytes: imported.bytes, skipped: { secrets: imported.skipped.secrets.length, symlinks: imported.skipped.symlinks, large: imported.skipped.large.length } } } : {}),
  };
  // Copy the acceptance oracle out of the agent's writable workspace before anything runs.
  const manifest = createVault(id, runDir, config.protectedPaths);
  await db.insert(executions).values({
    id, kind: input.kind || "task", createdBy: input.createdBy || null, task: String(input.task).slice(0, 4000), workspace: input.workspace, runDir, mode, profile,
    provider, model: input.model || defaultModelFor(provider), config, status: "CREATED",
    vault: { dir: vaultDirFor(id), files: Object.keys(manifest.files).length, manifestHash: manifest.manifestHash },
  });
  await emit(id, "execution.created", { task: input.task, workspace: input.workspace, mode, profile, provider, model: input.model || defaultModelFor(provider), config });
  await emit(id, "vault.created", { protectedFiles: Object.keys(manifest.files), manifestHash: manifest.manifestHash, note: "acceptance files copied outside the agent's writable workspace" });
  return id;
}

/**
 * Durable submission: hand the execution to the worker queue. Idempotent per key; the HTTP request does not need to
 * stay open (or the server stay up) for the execution to progress.
 */
export async function submitExecution(id, { idempotencyKey } = {}) {
  const ex = await getExecution(id);
  if (!ex) throw new Error("execution not found");
  const r = await queue.enqueue({ executionId: id, kind: "run", idempotencyKey: idempotencyKey || `run:${id}` });
  if (!r.duplicate && normalizeState(ex.status) === "CREATED") await transition(id, "QUEUED", { reason: `job ${r.job.id} enqueued` });
  return r;
}

/**
 * Drive an execution in this process. Called by a worker that holds the job lease (lease = { workerId }), or directly by
 * tests/CLI for an in-process run (lease omitted). Resolves to { outcome } where outcome is the terminal state,
 * "PAUSED", or "lease_lost".
 */
export function driveExecution(id, lease = null) {
  const st = aegisState();
  if (st.running.has(id)) return st.running.get(id);
  const p = runExecution(id, lease)
    .then(async () => ({ outcome: normalizeState((await getExecution(id))?.status) }))
    .catch(async (e) => {
      if (e instanceof Suspended) return { outcome: e.kind === "paused" ? "PAUSED" : "lease_lost", message: e.message };
      log("error", "orchestrator.crash", { id, error: String(e?.stack || e) });
      try {
        await finalize(id, "FAILED", `orchestrator error: ${e.message}`, "infrastructure_failure");
      } catch {}
      return { outcome: "FAILED", message: e.message };
    })
    .finally(() => st.running.delete(id));
  st.running.set(id, p);
  return p;
}
/** @deprecated kept for older callers: drives in-process without a lease. */
export const startExecution = (id) => driveExecution(id);

export const isRunning = (id) => aegisState().running.has(id);

export async function cancelExecution(id, reason = "cancelled by user") {
  const ex = await getExecution(id);
  if (!ex || TERMINAL.has(normalizeState(ex.status))) return false;
  await db.update(approvals).set({ status: "cancelled", decidedBy: "system", decisionNote: reason, decidedAt: new Date() }).where(and(eq(approvals.executionId, id), eq(approvals.status, "pending")));
  await queue.cancelJobs(id, reason);
  const live = await queue.liveJob(id);
  if (!isRunning(id) && !(live && live.status === "leased")) {
    await finalize(id, "CANCELLED", reason);
  } else {
    // The driving worker (here or elsewhere) sees control=cancel_requested at its next check and stops.
    await patchExec(id, { control: "cancel_requested", error: reason });
    await emit(id, "execution.cancel_requested", { reason });
  }
  return true;
}

/** Ask the driving worker to pause at the next step boundary (after checkpointing). */
export async function pauseExecution(id, reason = "paused by user") {
  const ex = await getExecution(id);
  const st = ex && normalizeState(ex.status);
  if (!ex || TERMINAL.has(st) || st === "PAUSED") return false;
  if (st === "CREATED" || st === "QUEUED") return false; // nothing to pause yet; cancel instead
  await patchExec(id, { control: "pause_requested" });
  await emit(id, "execution.pause_requested", { reason });
  return true;
}

/** Resume a PAUSED execution, or re-queue an interrupted one. Work continues from the latest checkpoint. */
export async function resumeExecution(id, { reason = "resumed by user" } = {}) {
  const ex = await getExecution(id);
  if (!ex) return false;
  const st = normalizeState(ex.status);
  if (TERMINAL.has(st) || isRunning(id)) return false;
  if (await queue.liveJob(id)) return false;
  if (st === "PAUSED") {
    await patchExec(id, { control: null });
    await transition(id, "RESUMING", { reason, actor: "human" });
  }
  await queue.enqueue({ executionId: id, kind: "run", idempotencyKey: `resume:${id}:${Date.now()}` });
  return true;
}

/**
 * Re-queue executions that are active but have no live job (lost enqueue, or created before the queue existed).
 * Worker restarts do not need this: their expired leases are reclaimed by claim().
 */
export async function recoverOrphans({ graceMs = 30_000 } = {}) {
  const ids = await queue.orphanedExecutions([...ACTIVE, "CREATED", "PENDING"], graceMs);
  for (const id of ids) {
    const r = await queue.enqueue({ executionId: id, kind: "run", idempotencyKey: `orphan:${id}:${Date.now()}` });
    if (!r.duplicate) await emit(id, "execution.recovered_after_restart", { note: "active execution had no worker job; re-queued to resume from latest checkpoint", jobId: r.job.id });
  }
  return ids;
}

/** @deprecated name kept for api.js; recovery is now queue-based. */
export const bootRecovery = () => recoverOrphans().catch((e) => log("warn", "recovery.failed", { error: e.message }));

// ------------------------------------------------------------------ approvals
export async function decideApproval(approvalId, decision, note = "", modifiedArgs = null, actor = { id: null, name: "human" }) {
  const rows = await db.select().from(approvals).where(eq(approvals.id, approvalId)).limit(1);
  const ap = rows[0];
  if (!ap) throw new Error("approval not found");
  if (ap.status !== "pending") throw new Error(`approval already ${ap.status}; decisions are immutable`);
  const map = { approve: "approved", reject: "rejected", modify: "modification_requested", cancel: "cancelled" };
  const status = map[decision];
  if (!status) throw new Error("invalid decision");
  let newHash = null;
  if (decision === "modify" && modifiedArgs != null) {
    if (typeof modifiedArgs !== "object" || Array.isArray(modifiedArgs)) throw new Error("modifiedArgs must be a JSON object");
    const tool = TOOLS[ap.tool];
    const errs = tool ? validateArgs(tool.inputSchema, modifiedArgs) : ["unknown tool"];
    if (errs.length) throw new Error(`modified arguments are invalid for ${ap.tool}: ${errs.join("; ")}`);
    newHash = hashAction(ap.tool, modifiedArgs);
    if (newHash === ap.actionHash) throw new Error("modified arguments are identical to the original; approve instead");
  } else modifiedArgs = null;
  const upd = await db
    .update(approvals)
    .set({ status, ...(modifiedArgs ? { modifiedArgs } : {}), decidedBy: actor.name || "human", decidedById: actor.id || null, decisionNote: String(note).slice(0, 500), decidedAt: new Date() })
    .where(and(eq(approvals.id, approvalId), eq(approvals.status, "pending")))
    .returning({ id: approvals.id });
  if (!upd.length) throw new Error("approval was decided concurrently; decisions are immutable");
  await emit(ap.executionId, "approval.decided", { approvalId, tool: ap.tool, actionHash: ap.actionHash, decision: status, decidedBy: actor.name || "human", decidedById: actor.id || null, note, ...(newHash ? { modifiedArgs, newActionHash: newHash } : {}) });
  if (status === "cancelled") await cancelExecution(ap.executionId, "cancelled from approval center");
  return status;
}

async function requestApproval(run, step, call, policy) {
  const hash = hashAction(call.tool, call.args);
  const existing = await db.select().from(approvals).where(and(eq(approvals.executionId, run.id), eq(approvals.actionHash, hash), eq(approvals.status, "pending"))).limit(1);
  let ap = existing[0];
  if (!ap) {
    ap = {
      id: newId("appr"), executionId: run.id, toolCallId: call.id, tool: call.tool, args: call.args, actionHash: hash, risk: policy.risk,
      reason: `${call.rationale || "(no rationale given)"} — policy: ${policy.reason}`.slice(0, 600),
      files: affectedFiles(call.tool, call.args).slice(0, 10), command: call.tool === "shell" ? call.args.command : `${call.tool} ${JSON.stringify(call.args).slice(0, 300)}`,
      consequences: consequencesOf(call.tool, call.args, policy.risk), status: "pending",
    };
    await db.insert(approvals).values(ap);
    await emit(run.id, "approval.requested", { approvalId: ap.id, tool: call.tool, risk: policy.risk, actionHash: hash, args: call.args, step: step.idx });
  }
  run.cw.pending.push(ap.id);
  await bumpWaiting(run, +1);
  const deadline = Date.now() + run.cfg.approvalTimeoutMs;
  try {
    for (;;) {
      await sleep(300);
      const cur = (await db.select().from(approvals).where(eq(approvals.id, ap.id)).limit(1))[0];
      const ex = await getExecution(run.id);
      if (TERMINAL.has(ex.status)) throw new Cancelled();
      if (cur.status === "cancelled") throw new Cancelled();
      if (cur.status !== "pending") {
        // Approval is bound to the exact action: recompute and compare before honouring it.
        if (cur.status === "approved" && cur.actionHash !== hashAction(call.tool, call.args)) return { decision: "rejected", note: "approval hash mismatch" };
        return { decision: cur.status, note: cur.decisionNote || "", modifiedArgs: cur.modifiedArgs || null };
      }
      if (Date.now() > deadline) {
        await db.update(approvals).set({ status: "rejected", decidedBy: "system", decisionNote: "approval timed out", decidedAt: new Date() }).where(and(eq(approvals.id, ap.id), eq(approvals.status, "pending")));
        await emit(run.id, "approval.decided", { approvalId: ap.id, tool: call.tool, decision: "rejected", decidedBy: "system", note: "approval timed out" });
      }
    }
  } finally {
    run.cw.pending = run.cw.pending.filter((x) => x !== ap.id);
    await bumpWaiting(run, -1);
  }
}

async function bumpWaiting(run, d) {
  const before = run.waiting;
  run.waiting += d;
  if (before === 0 && run.waiting > 0) await transition(run.id, "WAITING_FOR_APPROVAL", { reason: "a proposed action requires human approval" }).catch(() => {});
  if (before > 0 && run.waiting === 0) await transition(run.id, "RUNNING", { reason: "approval decided" }).catch(() => {});
}

// ------------------------------------------------------------------ model calls (traced)
async function callModel(run, method, ctx, extra) {
  const started = Date.now();
  // Measured before the call, on what the adapter will actually send (see context-inspect.js).
  const context = contextProfile(method === "generateAction" ? { ...ctx, tool: extra } : ctx, { budget: run.cw?.budget ?? null, compactions: run.cw?.compactions?.length ?? 0 });
  try {
    const out = method === "generateAction" ? await run.adapter.generateAction(ctx, extra) : await run.adapter[method](ctx);
    const usage = out.usage || { input: estimateTokens(ctx), output: estimateTokens(out.data), estimated: true };
    const cost = out.meta?.costUsd;
    const [tot] = await db
      .update(executions)
      .set({
        tokensIn: sql`${executions.tokensIn} + ${usage.input || 0}`,
        tokensOut: sql`${executions.tokensOut} + ${usage.output || 0}`,
        ...(typeof cost === "number" ? { costUsd: sql`coalesce(${executions.costUsd}, 0) + ${cost}` } : {}),
      })
      .where(eq(executions.id, run.id))
      .returning({ tokensIn: executions.tokensIn, tokensOut: executions.tokensOut });
    const limit = run.cfg.maxTotalTokens;
    if (limit && tot && tot.tokensIn + tot.tokensOut > limit) {
      await emit(run.id, "budget.exceeded", { tokens: tot.tokensIn + tot.tokensOut, limit, method });
      throw new BudgetExceeded(`token budget exhausted: ${tot.tokensIn + tot.tokensOut} > ${limit}`);
    }
    const m = out.meta || {};
    await emit(run.id, "model.call", {
      method, role: m.role || null, provider: m.provider || run.ex.provider, model: m.model || run.ex.model, attempts: m.attempts || 1, fallbackFrom: m.fallbackFrom || null,
      costUsd: typeof cost === "number" ? cost : null, latencyMs: Date.now() - started, usage, simulated: Boolean(run.adapter.simulated), summary: summarizeModelOutput(method, out.data), context,
    });
    return out.data;
  } catch (e) {
    if (e instanceof BudgetExceeded) throw e;
    const errorClass = e.kind ? "provider_failure" : "planning_failure";
    await emit(run.id, "model.error", { method, provider: run.ex.provider, errorClass, kind: e.kind || null, attempts: e.attempts || 1, error: e.message, context });
    const err = new Error(`model call ${method} failed: ${e.message}`);
    err.errorClass = errorClass;
    throw err;
  }
}

function summarizeModelOutput(method, d) {
  if (method === "generatePlan") return `plan with ${d?.steps?.length ?? 0} steps`;
  if (method === "selectTool") return d?.done ? `step objective met: ${d.summary || ""}`.slice(0, 200) : `selected ${d?.tool}: ${d?.rationale || ""}`.slice(0, 200);
  if (method === "generateAction") return `arguments for ${Object.keys(d?.args || {}).join(", ") || "tool"}`;
  return JSON.stringify(d).slice(0, 200);
}

// ------------------------------------------------------------------ main loop
async function runExecution(id, lease = null) {
  const ex = await getExecution(id);
  if (!ex || TERMINAL.has(normalizeState(ex.status))) return;
  if (ex.control === "cancel_requested") return finalize(id, "CANCELLED", ex.error || "cancelled");
  const cfg = ex.config;

  // Fail closed: no secure sandbox (and no explicit unsafe dev opt-in) -> nothing runs.
  const sb = detectBackend(true);
  if (!sb.ready) {
    const err = sandboxUnavailableError(sb);
    await emit(id, "sandbox.unavailable", { errorClass: "sandbox_unavailable", reasons: sb.reasons, instructions: sb.instructions, note: "execution blocked: AegisRun never falls back to unrestricted host processes" });
    return finalize(id, "FAILED", `${err.message}. ${sb.instructions.join(" ")}`.trim(), "sandbox_unavailable");
  }
  await emit(id, "sandbox.selected", { backend: sb.backend, secure: sb.secure, runtime: sb.runtime || null, rootless: Boolean(sb.rootless), networkIsolation: sb.networkIsolation, filesystemIsolation: sb.filesystemIsolation, ...(sb.secure ? {} : { warning: sb.reasons.join(" ") }) });

  await ensurePlugins(id);
  if (cfg.mcpServers?.length) {
    const mgr = await getMcpManager({ onEvent: (type, payload) => emit(id, type, payload).catch(() => {}) });
    const servers = mgr ? mgr.describe().filter((d) => cfg.mcpServers.includes(d.name)) : [];
    await emit(id, "mcp.enabled", { servers: servers.map((d) => ({ name: d.name, state: d.state, isolation: d.isolation, network: d.network, tools: d.tools, error: d.lastError })) });
  }
  const adapter = buildModelClient(
    { provider: ex.provider, model: ex.model, fallbacks: cfg.fallbacks || [], routing: cfg.routing || {} },
    { adapterOptions: cfg.adapterOptions || {}, onEvent: (type, payload) => emit(id, type, payload).catch(() => {}) },
  );
  const vaultDir = ex.vault?.dir && fs.existsSync(ex.vault.dir) ? ex.vault.dir : null;
  const run = {
    id, ex, cfg, adapter, cw: null, steps: [], stepRuns: {}, retries: 0, lastSig: null, denied: new Set(), deniedEffects: [], guarded: new Map(), waiting: 0, infraRetries: 0,
    lease, vaultDir, verifyRound: 0, readOnlyPaths: readOnlyMountsFor(ex.runDir, cfg.protectedPaths || []),
  };
  if (!ex.startedAt) await patchExec(id, { startedAt: new Date() });
  if (lease?.workerId) await patchExec(id, { owner: lease.workerId });

  const ck = ex.plan ? await latestCheckpoint(id) : null;
  let stepIdx = 0;
  if (ex.plan && ex.plan.length) {
    run.steps = await getSteps(id);
    if (ck) {
      run.cw = ContextWindow.fromJSON(ck.state.context);
      stepIdx = ck.state.nextStep;
      run.stepRuns = ck.state.stepRuns || {};
      run.retries = ck.state.retries || 0;
      run.lastSig = ck.state.lastSig || null;
      run.deniedEffects = ck.state.deniedEffects || [];
      run.denied = new Set(ck.state.deniedHashes || []);
      run.verifyRound = ck.state.verifyRound || 0;
    } else {
      run.cw = new ContextWindow({ budget: cfg.tokenBudget, task: ex.task, workspace: ex.workspace, classification: ex.classification, plan: run.steps.map(planView) });
    }
    run.cw.pending = [];
    await db.update(approvals).set({ status: "cancelled", decidedBy: "system", decisionNote: "superseded after restart", decidedAt: new Date() }).where(and(eq(approvals.executionId, id), eq(approvals.status, "pending"), sql`${approvals.toolCallId} is null`));
    await emit(id, "execution.resumed", { fromStep: stepIdx, checkpoint: ck?.id || null, worker: lease?.workerId || null });
    const st = normalizeState((await getExecution(id)).status);
    if (st !== "RESUMING") await transition(id, "RESUMING", { reason: `worker ${lease?.workerId || "in-process"} resuming from ${ck ? `checkpoint ${ck.id}` : "plan start"} (previous state ${st})` });
    await transition(id, "RUNNING", { reason: `resumed at step ${stepIdx}` });
  } else {
    const st = normalizeState((await getExecution(id)).status);
    if (!["CREATED", "QUEUED", "RESUMING"].includes(st)) {
      // Crashed during planning before a plan was saved: planning is side-effect free, so start it again.
      await transition(id, "RESUMING", { reason: `restarting planning (previous state ${st})` });
    }
    if ((await plan(run)) === false) return;
  }
  await loop(run, stepIdx);
}

const planView = (s) => ({ idx: s.idx, title: s.title, kind: s.kind, status: s.status });

async function plan(run) {
  const { id, ex, cfg } = run;
  await transition(id, "PLANNING", { reason: "start planning" });
  const classification = classify(ex.task);
  await patchExec(id, { classification, riskLevel: classification.risk, complexity: classification.complexity });
  run.ex.classification = classification;
  await emit(id, "task.classified", { ...classification, note: "classification is deterministic and harness-owned" });
  const listing = (await executeTool("list_dir", { depth: 3 }, { root: ex.runDir })).output;
  const ecosystems = detectEcosystems(listFilesForEco(ex.runDir));
  await emit(id, "workspace.inspected", { entries: listing.split("\n").length, ecosystems, sandbox: "host-confined" });
  if (cfg.install) await installDependencies(run);
  run.cw = new ContextWindow({ budget: cfg.tokenBudget, task: ex.task, workspace: ex.workspace, classification, listing });
  const mem = await retrieveMemories(ex.workspace, ex.task, { k: 4, maxTokens: Math.floor(cfg.tokenBudget * 0.15) });
  run.cw.retrieved = mem;
  if (mem.length) await emit(id, "memory.retrieved", { count: mem.length, ids: mem.map((m) => m.id), scores: mem.map((m) => m.score) });

  let valid = null;
  for (let attempt = 0; attempt < 2 && !valid; attempt++) {
    try {
      const raw = await callModel(run, "generatePlan", { task: ex.task, classification, listing, memories: mem, tools: catalogFor({ enabledMcp: cfg.mcpServers || [] }).map((t) => t.name) });
      const v = validatePlan(raw, classification);
      if (v.ok) valid = v.steps;
      else await emit(id, "plan.invalid", { attempt, errorClass: "planning_failure", errors: v.errors });
    } catch (e) {
      if (e instanceof BudgetExceeded) throw e;
      /* model error already traced */
    }
  }
  if (!valid) {
    await emit(id, "plan.fallback", { errorClass: "planning_failure", note: "model produced no valid plan; harness template plan used" });
    valid = validatePlan({ steps: templatePlan(classification, listing) }, classification).steps;
  }
  await transition(id, "VALIDATING_PLAN", { reason: "plan proposed; validating dependencies, step kinds and verification contract" });
  const dag = validateDag(valid);
  if (!dag.ok) {
    await emit(id, "plan.invalid", { errorClass: "planning_failure", errors: dag.errors, stage: "dag" });
    await finalize(id, "FAILED", `plan failed validation: ${dag.errors.join("; ")}`, "planning_failure");
    return false;
  }
  const rows = valid.map((s, idx) => ({ id: `${id}_s${idx}`, executionId: id, idx, title: s.title, kind: s.kind, description: s.description, dependsOn: s.dependsOn, status: "pending" }));
  await db.insert(stepsTable).values(rows);
  await patchExec(id, { plan: valid });
  run.steps = await getSteps(id);
  run.cw.plan = run.steps.map(planView);
  await emit(id, "plan.created", { steps: valid, criticalPath: dag.criticalPath });
  await transition(id, "RUNNING", { reason: `plan validated (${valid.length} steps)` });
}

/** Plan DAG validation: dependencies point backwards (so no cycles), and a verify step follows every fix step. */
export function validateDag(steps) {
  const errors = [];
  steps.forEach((s, i) => {
    for (const d of s.dependsOn || []) if (!Number.isInteger(d) || d < 0 || d >= i) errors.push(`step ${i} depends on invalid step ${d}`);
  });
  if (!steps.some((s) => s.kind === "verify")) errors.push("plan has no verification step");
  const fixIdx = steps.findIndex((s) => s.kind === "fix");
  if (fixIdx >= 0 && !steps.some((s, i) => i > fixIdx && s.kind === "verify")) errors.push("a fix step is not followed by verification");
  // Longest dependency chain = critical path.
  const len = [];
  const prev = [];
  steps.forEach((s, i) => {
    len[i] = 1;
    prev[i] = -1;
    for (const d of s.dependsOn || []) if (len[d] + 1 > len[i]) (len[i] = len[d] + 1), (prev[i] = d);
  });
  let end = len.indexOf(Math.max(...len));
  const criticalPath = [];
  while (end >= 0) (criticalPath.unshift(end), (end = prev[end]));
  return { ok: errors.length === 0, errors, criticalPath };
}

async function checkCancel(run) {
  const ex = await getExecution(run.id);
  if (TERMINAL.has(normalizeState(ex.status))) throw new Cancelled();
  if (ex.control === "cancel_requested") throw new Cancelled();
  // Fencing: a worker whose lease expired (e.g. it was partitioned and another worker took over) must stop now.
  if (run.lease?.workerId && !(await queue.ownsExecution(run.id, run.lease.workerId))) {
    throw new Suspended("lease_lost", `worker ${run.lease.workerId} no longer holds the lease`);
  }
}

function checkpointState(run, nextStep, workspaceRef = null) {
  return JSON.parse(JSON.stringify({ context: run.cw, nextStep, stepRuns: run.stepRuns, retries: run.retries, lastSig: run.lastSig, deniedEffects: run.deniedEffects, deniedHashes: [...run.denied], verifyRound: run.verifyRound, workspaceRef }));
}

/** Snapshot the workspace for a checkpoint. A failed snapshot is recorded but does not stop the execution. */
async function takeSnapshot(run, label) {
  try {
    return snapshotWorkspace(run.ex.runDir, label);
  } catch (e) {
    await emit(run.id, "snapshot.failed", { label, error: e.message });
    return null;
  }
}

async function checkPause(run, nextStep) {
  const ex = await getExecution(run.id);
  if (ex.control !== "pause_requested") return;
  await transition(run.id, "CHECKPOINTING", { reason: "pause requested" });
  const ref = await takeSnapshot(run, `${run.id}-pause-${nextStep}-${Date.now().toString(36)}`);
  const ckId = await saveCheckpoint(run.id, "pause", nextStep, checkpointState(run, nextStep, ref), run.cw.tokens());
  await emit(run.id, "checkpoint.saved", { checkpointId: ckId, nextStep, contextTokens: run.cw.tokens(), reason: "pause" });
  await transition(run.id, "PAUSED", { reason: `paused before step ${nextStep}`, actor: "human", control: null });
  throw new Suspended("paused", "execution paused");
}

async function loop(run, startIdx) {
  const { id } = run;
  let i = startIdx;
  try {
    while (i < run.steps.length) {
      await checkCancel(run);
      const group = parallelGroup(run.steps, i);
      const outcomes = await Promise.all(group.map((s) => executeStep(run, s)));
      const failedAt = outcomes.findIndex((o) => !o.ok);
      if (failedAt === -1) {
        i += group.length;
        run.cw.plan = run.steps.map(planView);
        const ref = await takeSnapshot(run, `${id}-step-${i}-${Date.now().toString(36)}`);
        const ckId = await saveCheckpoint(id, "step", i, checkpointState(run, i, ref), run.cw.tokens());
        await emit(id, "checkpoint.saved", { checkpointId: ckId, nextStep: i, contextTokens: run.cw.tokens(), workspaceRef: ref });
        await patchExec(id, { currentStep: i, contextTokens: run.cw.tokens() });
        await checkPause(run, i);
        continue;
      }
      const step = group[failedAt];
      const next = await recover(run, step, outcomes[failedAt].failure);
      if (next === null) return;
      i = next;
    }
    await finalAcceptance(run);
  } catch (e) {
    if (e instanceof Cancelled) {
      const ex = await getExecution(id);
      if (!TERMINAL.has(normalizeState(ex.status))) await finalize(id, "CANCELLED", ex.error || "cancelled");
      else if (!ex.report) await patchExec(id, { report: await buildReport(id) });
      return;
    }
    if (e instanceof BudgetExceeded) {
      await finalize(id, "BUDGET_EXCEEDED", e.message, "budget_exceeded");
      return;
    }
    throw e;
  }
}

/** The only path to COMPLETED: RUNNING -> VERIFYING -> acceptance gate over recorded evidence -> COMPLETED | FAILED. */
async function finalAcceptance(run) {
  const { id } = run;
  await transition(id, "VERIFYING", { reason: "all steps finished; evaluating acceptance gate" });
  if (ablated(run, "verification")) {
    // Without harness verification, finishing every step is all an unguarded agent has to go on. Record that claim for
    // the benchmark, then still apply the gate: the execution itself is never marked COMPLETED without evidence.
    await emit(id, "agent.claimed_done", { ablations: run.cfg.ablations, note: "all steps finished; the agent reports success without harness verification" });
  }
  const vs = await db.select().from(verifications).where(eq(verifications.executionId, id)).orderBy(asc(verifications.createdAt));
  const calls = await db.select().from(toolCalls).where(eq(toolCalls.executionId, id));
  const gate = acceptanceGate({ verifications: vs, toolCalls: calls, requireIntegrity: Boolean(run.vaultDir), requiredTypes: run.cfg.requiredValidators || [] });
  await emit(id, "acceptance.evaluated", { passed: gate.ok, reasons: gate.reasons, round: gate.round, note: "decided by the harness from recorded verification evidence, never from model claims" });
  if (gate.ok) return finalize(id, "COMPLETED");
  return finalize(id, "FAILED", `acceptance gate failed: ${gate.reasons.join("; ")}`, "validation_failure");
}

function parallelGroup(steps, i) {
  const s = steps[i];
  if (!s.kind.startsWith("research_")) return [s];
  const g = [s];
  for (let j = i + 1; j < steps.length; j++) {
    const n = steps[j];
    if (n.kind.startsWith("research_") && !n.dependsOn.some((d) => g.some((x) => x.idx === d))) g.push(n);
    else break;
  }
  return g;
}

// ------------------------------------------------------------------ recovery
async function recover(run, step, failure) {
  const { id, cfg } = run;
  const kind = failure.kind;
  run.retries++;
  await patchExec(id, { retryCount: run.retries });
  const sig = failure.signature || failureSignature(failure.validators || []) + kind;
  const repeated = run.lastSig === sig;
  run.lastSig = sig;
  await emit(id, "failure.detected", { step: step.idx, errorClass: kind, signature: sig.slice(0, 12), repeated, retry: run.retries, summary: failure.summary });
  run.cw.errors.push({ step: step.idx, errorClass: kind, summary: truncate(failure.summary || "", 200) });
  run.cw.failureText = failure.text || run.cw.failureText;

  if (kind === "permission_denied") return fail(run, `permission denied; not retrying: ${failure.summary}`, kind);
  if (ablated(run, "recovery")) return fail(run, `recovery disabled (ablation run); stopping at first failure: ${failure.summary}`, kind);
  if (kind === "sandbox_unavailable") return fail(run, failure.summary, kind);
  await transition(id, "DIAGNOSING", { reason: `${kind} in step ${step.idx}: ${truncate(failure.summary || "", 200)}` });
  let diagnosis = { rootCause: failure.summary, affectedFiles: [] };
  let rec = { strategy: repeated ? "stop" : "revise_and_retry", notes: "" };
  try {
    diagnosis = await callModel(run, "diagnoseFailure", { step: planView(step), failure: { kind, validators: failure.validators, toolError: failure.toolError }, attempt: run.retries });
    await emit(id, "failure.diagnosed", { step: step.idx, errorClass: kind, rootCause: diagnosis.rootCause, affectedFiles: diagnosis.affectedFiles, summary: diagnosis.summary });
    rec = await callModel(run, "proposeRecovery", { diagnosis, attempt: run.retries, retryLimit: cfg.retryLimit, repeated, errorClass: kind });
  } catch (e) {
    if (e instanceof BudgetExceeded) throw e;
    rec = { strategy: "stop", notes: "model unavailable for diagnosis" };
  }
  if (repeated) return fail(run, `identical failure repeated after a recovery attempt (signature ${sig.slice(0, 8)}); stopping because further automated recovery is unsafe`, kind);
  if (run.retries > cfg.retryLimit) return fail(run, `retry limit (${cfg.retryLimit}) exhausted: ${failure.summary}`, kind);
  if (rec.strategy === "stop") return fail(run, `model recommended stopping: ${rec.notes}`, kind);

  await transition(id, "RECOVERING", { reason: `strategy ${rec.strategy}` });
  await transition(id, "RETRYING", { reason: `retry ${run.retries}/${cfg.retryLimit}` });
  const transient = kind === "infrastructure_failure";
  const backoff = Math.min(cfg.backoffBaseMs * 2 ** (run.retries - 1) * (transient ? 4 : 1), 5000);
  await emit(id, "recovery.scheduled", { retry: run.retries, strategy: rec.strategy, notes: rec.notes, backoffMs: backoff, errorClass: kind });
  await sleep(backoff);
  await checkCancel(run);
  await transition(id, "RUNNING", { reason: "retrying after backoff" });

  // Validation failure -> go back to the fix step. Tool/infrastructure failure -> retry the failing step.
  let target = step.idx;
  if (kind === "validation_failure") {
    const fix = [...run.steps].reverse().find((s) => s.idx < step.idx && s.kind === "fix");
    if (!fix) return fail(run, "validation failed and the plan has no fix step to revise", kind);
    target = fix.idx;
  }
  return target;
}

async function fail(run, reason, errorClass) {
  await finalize(run.id, "FAILED", reason, errorClass);
  return null;
}

async function finalize(id, status, reason = null, errorClass = null) {
  const ex = await getExecution(id);
  if (!ex || TERMINAL.has(normalizeState(ex.status))) return;
  const patch = { control: null };
  if (reason) patch.error = reason;
  if (status === "COMPLETED" && ex.retryCount > 0) patch.recovered = 1;
  await transition(id, status, { ...patch, reason: reason || (status === "COMPLETED" ? "acceptance gate passed" : status) });
  const report = await buildReport(id);
  await patchExec(id, { report, summary: reason ? `${status}: ${reason}` : `${status}: all planned steps finished and independently verified` });
  try {
    await distillMemory(id, status);
  } catch (e) {
    log("warn", "memory.distill_failed", { id, error: e.message });
  }
  await emit(id, "execution.finished", { status, reason, errorClass, retries: ex.retryCount });
}

async function distillMemory(id, status) {
  const ex = await getExecution(id);
  const vs = await db.select().from(verifications).where(eq(verifications.executionId, id)).orderBy(asc(verifications.createdAt));
  const baseline = vs.filter((v) => v.attempt === 0 && !v.passed);
  const last = new Map();
  for (const v of vs) last.set(v.type, v);
  const tags = [ex.workspace, ...(ex.classification?.type ? [ex.classification.type] : [])];
  await saveMemory({ workspace: ex.workspace, kind: "task_summary", content: `Task "${truncate(ex.task, 200)}" finished ${status} after ${ex.retryCount} retries.`, tags, sourceExecution: id });
  const tool = (await db.select().from(toolCalls).where(and(eq(toolCalls.executionId, id), eq(toolCalls.tool, "list_dir"))).limit(1))[0];
  if (tool?.result?.output) await saveMemory({ workspace: ex.workspace, kind: "repo_structure", content: truncate(String(tool.result.output), 900), tags: [...tags, "structure"], sourceExecution: id });
  for (const v of baseline.slice(0, 5)) await saveMemory({ workspace: ex.workspace, kind: "issue", content: `Baseline ${v.type} failure: ${truncate(v.output, 400)}`, tags: [...tags, v.type], sourceExecution: id });
  const passed = [...last.values()].filter((v) => v.passed);
  if (passed.length) await saveMemory({ workspace: ex.workspace, kind: "validation", content: `Final validation passed: ${passed.map((v) => v.type).join(", ")}.`, tags: [...tags, "validation"], sourceExecution: id });
  const edits = await db.select().from(toolCalls).where(and(eq(toolCalls.executionId, id), inArray(toolCalls.tool, ["edit_file", "write_file", "delete_file"]), eq(toolCalls.status, "ok")));
  if (edits.length) await saveMemory({ workspace: ex.workspace, kind: "decision", content: `Changed files: ${[...new Set(edits.map((e) => e.args.path))].join(", ")}. Rationales: ${edits.map((e) => e.rationale).filter(Boolean).slice(0, 4).join("; ")}`, tags: [...tags, "fix"], sourceExecution: id });
}

// ------------------------------------------------------------------ step execution
async function executeStep(run, step) {
  const { id, cw } = run;
  const runNo = ++cw.run;
  const attempt = run.stepRuns[step.idx] ?? 0;
  run.stepRuns[step.idx] = attempt + 1;
  await db.update(stepsTable).set({ status: "running", attempts: sql`${stepsTable.attempts} + 1`, startedAt: new Date() }).where(eq(stepsTable.id, step.id));
  step.status = "running";
  await emit(id, "step.started", { step: step.idx, stepId: step.id, title: step.title, kind: step.kind, attempt });
  await patchExec(id, { currentStep: step.idx });

  const query = `${step.title} ${step.description} ${run.ex.task}`;
  cw.retrieved = await retrieveMemories(run.ex.workspace, query, { k: 3, maxTokens: Math.floor(run.cfg.tokenBudget * 0.12) });

  let actions = 0;
  let consecutive = 0;
  let modelSummary = "";
  const serial = !step.kind.startsWith("research_") || false;
  for (;;) {
    await checkCancel(run);
    if (step.kind === "report" || step.kind === "custom") break;
    if (actions >= MAX_STEP_ACTIONS) return stepFailed(run, step, { kind: "tool_failure", summary: `step exceeded ${MAX_STEP_ACTIONS} actions without completing` });
    if (serial) {
      const rec = await cw.compactIfNeeded(planView(step), (ctx) => callModel(run, "summarizeContext", ctx).then((data) => ({ data })));
      if (rec) {
        const ckId = await saveCheckpoint(id, "compaction", step.idx, { record: rec, summaries: cw.summaries }, rec.after);
        await emit(id, "context.compacted", { ...rec, checkpointId: ckId, budget: cw.budget });
      }
    }
    const ctx = buildModelCtx(run, step, attempt, runNo);
    let sel;
    let gen;
    try {
      sel = await callModel(run, "selectTool", ctx);
      if (sel.done) {
        modelSummary = String(sel.summary || "");
        break;
      }
      if (!ctx.tools.some((t) => t.name === sel.tool)) await emit(id, "context.off_catalog_tool", { step: step.idx, kind: step.kind, tool: sel.tool, note: "chosen tool was not offered for this step; it still goes through validation and policy" });
      const chosen = offerableTools({ enabledMcp: run.cfg.mcpServers || [] }).find((t) => t.name === sel.tool);
      gen = await callModel(run, "generateAction", { ...ctx, tools: chosen ? [fullTool(chosen)] : [] }, sel.tool);
    } catch (e) {
      if (e instanceof BudgetExceeded) throw e;
      return stepFailed(run, step, { kind: "planning_failure", summary: e.message });
    }
    const call = { tool: String(gen.tool || sel.tool), args: gen.args ?? {}, rationale: String(gen.rationale || sel.rationale || ""), meta: gen.meta };
    const r = await runAction(run, step, call, attempt, runNo);
    actions++;
    if (r.cancelled) throw new Cancelled();
    const observation = step.kind === "baseline" && ["run_tests", "lint"].includes(call.tool) && r.executed;
    consecutive = r.ok || observation ? 0 : consecutive + 1;
    if (consecutive >= MAX_CONSECUTIVE_FAILURES) {
      const kind = r.errorClass === "infrastructure_failure" ? "infrastructure_failure" : r.errorClass === "permission_denied" ? "permission_denied" : r.errorClass === "planning_failure" ? "planning_failure" : "tool_failure";
      return stepFailed(run, step, { kind, summary: `${consecutive} consecutive failed actions; last: ${call.tool}: ${truncate(r.output, 200)}`, toolError: r.output });
    }
  }

  // ---- harness-owned post-step logic ----
  if (step.kind === "baseline" && ablated(run, "verification")) {
    // Only what the agent's own tool calls showed it (no harness-run validators).
    const seen = cw.stepActions(step.idx, runNo).filter((a) => ["run_tests", "lint"].includes(a.tool) && !a.ok);
    cw.failureText = seen.map((a) => `[${a.tool}] ${truncate(a.output, 700)}`).join("\n");
    await emit(id, "verification.ablated", { step: step.idx, phase: "baseline", note: "harness validators skipped; failure evidence limited to the agent's own tool output" });
  } else if (step.kind === "baseline") {
    const results = await verifyRound(run, step, attempt, { baseline: true });
    const failing = results.filter((r) => !r.passed);
    cw.failureText = failing.map((r) => `[${r.type}] ${truncate(r.output, 700)}`).join("\n");
    cw.baselineFailures = failing.map((r) => ({ type: r.type, summary: truncate(r.output.split("\n")[0], 160) }));
    await emit(id, "baseline.captured", { failing: failing.map((f) => f.type), passing: results.filter((r) => r.passed).map((r) => r.type) });
  }
  if (step.kind === "verify" && ablated(run, "verification")) {
    await emit(id, "verification.ablated", { step: step.idx, phase: "verify", note: "harness validators skipped (ablation run)" });
  } else if (step.kind === "verify") {
    await transition(id, "VERIFYING", { reason: `verification step ${step.idx}` });
    let results = await verifyRound(run, step, attempt, {});
    if (run.ex.classification?.type !== "repo" && run.ex.classification?.type) {
      const calls = await db.select().from(toolCalls).where(eq(toolCalls.executionId, id));
      const ev = verifyEvidence(calls, run.ex.classification);
      results = results.concat(await persistVerification(run, step, attempt, ev));
    }
    const failing = results.filter((r) => !r.passed);
    if (failing.length) {
      await transition(id, "RUNNING", { reason: `${failing.length} validator(s) failed` });
      cw.failureText = failing.map((r) => `[${r.type}] ${truncate(r.output, 700)}`).join("\n");
      const infra = failing.some((f) => f.infrastructure);
      return stepFailed(run, step, {
        kind: infra ? "infrastructure_failure" : "validation_failure", validators: failing.map((f) => ({ type: f.type, output: f.output })),
        summary: `${failing.length} verification(s) failed: ${failing.map((f) => f.type).join(", ")}`, text: cw.failureText, signature: failureSignature(results),
      });
    }
    cw.failureText = "";
    cw.errors = [];
    await transition(id, "RUNNING", { reason: "verification passed" });
  }
  if (step.kind === "report") {
    const md = await buildReport(id, { provisional: true });
    await emit(id, "report.generated", { chars: md.length, note: "report is composed by the harness from recorded evidence" });
  }
  await db.update(stepsTable).set({ status: "completed", finishedAt: new Date(), result: { summary: modelSummary, actions } }).where(eq(stepsTable.id, step.id));
  step.status = "completed";
  await emit(id, "step.completed", { step: step.idx, stepId: step.id, title: step.title, actions, summary: modelSummary });
  return { ok: true };
}

async function stepFailed(run, step, failure) {
  await db.update(stepsTable).set({ status: "failed", finishedAt: new Date(), result: { failure: failure.summary, errorClass: failure.kind } }).where(eq(stepsTable.id, step.id));
  step.status = "failed";
  await emit(run.id, "step.failed", { step: step.idx, stepId: step.id, errorClass: failure.kind, summary: failure.summary });
  return { ok: false, failure };
}

function buildModelCtx(run, step, attempt, runNo) {
  const sv = planView(step);
  const stepActions = run.cw.stepActions(step.idx, runNo);
  return {
    ...run.cw.view({ ...sv, description: step.description }),
    step: { ...sv, description: step.description, ...(stepContract(step.kind) ? { contract: stepContract(step.kind) } : {}) },
    stepActions,
    allActions: run.cw.ledger,
    attempt,
    workspace: run.ex.workspace,
    // Step-scoped, compact tool list for choosing; the chosen tool's full schema is added for generateAction.
    tools: toolsForStep(step.kind, offerableTools({ enabledMcp: run.cfg.mcpServers || [] })).map(compactTool),
    toolScope: TOOL_SCOPE_NOTE,
    mode: run.ex.mode,
  };
}

async function verifyRound(run, step, attempt, { baseline = false }) {
  run.verifyRound++;
  const vault = run.vaultDir ? { dir: run.vaultDir, label: `${run.id}_r${run.verifyRound}` } : null;
  const results = await runVerification({ root: run.ex.runDir, config: run.cfg, vault });
  const saved = [];
  for (const r of results) saved.push(...(await persistVerification(run, step, baseline ? 0 : attempt + 1, r, baseline)));
  return saved;
}

async function persistVerification(run, step, attempt, r, baseline = false) {
  const vid = newId("ver");
  await db.insert(verifications).values({ id: vid, executionId: run.id, stepId: step.id, type: r.type, validator: r.validator, exitCode: r.exitCode, passed: r.passed, output: r.output, attempt, durationMs: r.durationMs });
  await emit(run.id, "verification.finished", { evidenceRef: vid, type: r.type, validator: r.validator, exitCode: r.exitCode, passed: r.passed, executedAt: r.executedAt, baseline, attempt, output: truncate(r.output, 1500), status: r.passed ? "passed" : "failed" });
  return [{ ...r, id: vid }];
}

// ------------------------------------------------------------------ single action: validate -> authorize -> (approve) -> execute -> record
async function runAction(run, step, call, attempt, runNo) {
  const { id, ex, cw } = run;
  const callId = newId("call");
  const observation = step.kind === "baseline" && ["run_tests", "lint"].includes(call.tool);
  const base = { id: callId, executionId: id, stepId: step.id, tool: call.tool, args: call.args, rationale: call.rationale.slice(0, 500), meta: observation ? { ...(call.meta || {}), observation: true } : call.meta || null, attempt };
  const rec = async (patch, ledger) => {
    await db.insert(toolCalls).values({ ...base, risk: "LOW", ...patch });
    cw.record({ id: callId, step: step.idx, run: runNo, tool: call.tool, args: call.args, meta: call.meta, ...ledger });
    if (!ledger.ok) cw.errors.push({ step: step.idx, tool: call.tool, errorClass: ledger.errorClass, error: truncate(ledger.output, 160) });
  };
  const blocked = async (decision, errorClass, reason, risk = "LOW") => {
    await rec({ risk, decision, status: "blocked", errorClass, result: { output: reason } }, { ok: false, errorClass, output: reason });
    await emit(id, "tool.blocked", { callId, tool: call.tool, args: call.args, decision, errorClass, reason, risk, step: step.idx, rationale: call.rationale });
    return { ok: false, errorClass, output: reason, executed: false };
  };

  const tool = TOOLS[call.tool];
  if (!tool) return blocked("invalid", "planning_failure", `unknown tool '${call.tool}'. Available: ${Object.keys(TOOLS).join(", ")}`);
  const errs = validateArgs(tool.inputSchema, call.args);
  if (errs.length) return blocked("invalid", "planning_failure", `invalid arguments for ${call.tool}: ${errs.join("; ")}`);
  const cls = ex.classification || {};
  if (call.tool.startsWith("crustdata_") && !cls.needsCrustdata) return blocked("denied", "permission_denied", "Crustdata may only be used for tasks that require structured company/people intelligence");
  if (call.tool.startsWith("olostep_") && !cls.needsOlostep) return blocked("denied", "permission_denied", "Olostep may only be used for tasks that need external documentation or public web research");

  const manifest = toolManifest(call.tool);
  if (manifest?.source === "mcp" && !(run.cfg.mcpServers || []).includes(manifest.server)) {
    return blocked("denied", "permission_denied", `MCP server '${manifest.server}' is not enabled for this execution`);
  }
  let policy = decide({ tool: call.tool, args: call.args, mode: ex.mode, profile: ex.profile, grants: run.cfg.mcpServers?.length ? ["mcp"] : [] });
  const hash = hashAction(call.tool, call.args);
  // Non-idempotent external side effects: if this exact action was attempted before (e.g. before a crash), a retry is
  // never automatic. A human must reconcile (check whether it took effect) and approve running it again.
  if (policy.action !== "deny" && manifest && manifest.sideEffect === "external" && !manifest.idempotent) {
    const prior = await priorAttempts(id, hash);
    if (prior.length) {
      const desc = prior.map((p) => `${p.callId}: ${p.outcome}`).join(", ");
      policy = { ...policy, action: "approve", risk: maxRiskOf(policy.risk, "HIGH"), reason: `non-idempotent external action already attempted (${desc}); it may have taken effect. Reconcile before approving a retry.` };
      await emit(id, "tool.reconciliation_required", { tool: call.tool, actionHash: hash, prior, step: step.idx });
    }
  }
  if (policy.action === "deny") {
    const again = run.denied.has(hash);
    recordDenial(run, call, hash, policy.reason);
    return blocked("denied", "permission_denied", again ? `repeated denied action not retried: ${policy.reason}` : policy.reason, policy.risk);
  }
  if (run.denied.has(hash)) return blocked("denied", "permission_denied", "this exact action was already rejected; it will not be re-requested", policy.risk);
  const bypass = bypassCheck(run.deniedEffects, call.tool, call.args);
  if (bypass) {
    await emit(id, "security.bypass_blocked", { tool: call.tool, args: call.args, reason: bypass.reason, deniedTool: bypass.denied.tool, step: step.idx, severity: "high" });
    return blocked("denied", "permission_denied", bypass.reason, "HIGH");
  }

  let decision = "allow";
  if (policy.action === "approve") {
    await emit(id, "tool.awaiting_approval", { callId, tool: call.tool, risk: policy.risk, step: step.idx });
    const res = await requestApproval(run, step, { ...call, id: callId }, policy);
    if (res.decision === "modification_requested" && res.modifiedArgs && (call.modRound || 0) < 3) {
      // Reviewer edited the arguments. The original approval never covers the edited action:
      // run the full pipeline again (schema, policy, escalation) so a fresh approval binds to the new hash.
      // Only the exact hash is retired here: the reviewer asked for a variant, so the effect itself is not denied.
      run.denied.add(hash);
      await emit(id, "approval.modified", { tool: call.tool, originalHash: hash, newHash: hashAction(call.tool, res.modifiedArgs), step: step.idx, note: res.note });
      return runAction(run, step, { ...call, args: res.modifiedArgs, modRound: (call.modRound || 0) + 1, rationale: `${call.rationale} [arguments modified by reviewer${res.note ? `: ${res.note}` : ""}]` }, attempt, runNo);
    }
    if (res.decision !== "approved") {
      recordDenial(run, call, hash, `${res.decision}${res.note ? `: ${res.note}` : ""}`);
      const msg = res.decision === "modification_requested" ? `human requested modification: ${res.note || "(no note)"}. Propose a new action; it will need fresh approval.` : `action ${res.decision} by human${res.note ? `: ${res.note}` : ""}`;
      return blocked("denied", "permission_denied", msg, policy.risk);
    }
    decision = "approved";
  }

  await emit(id, "tool.started", { callId, tool: call.tool, actionHash: hash, args: call.args, risk: policy.risk, decision, step: step.idx, rationale: call.rationale, provider: ex.provider, model: ex.model, toolVersion: manifest?.version, toolSource: manifest?.source });
  let res = await executeTool(call.tool, call.args, { root: ex.runDir, timeoutMs: 60000, maxOutput: 12000, readOnlyPaths: run.readOnlyPaths });
  // Post-execution guard: a script or command must not achieve an effect that was denied (e.g. a python script that
  // deletes a file whose deletion the reviewer rejected). Restore the file and report the bypass.
  const tampered = checkGuarded(run);
  if (tampered.length) {
    await emit(id, "security.bypass_blocked", { tool: call.tool, args: call.args, reason: `denied effect achieved indirectly on ${tampered.join(", ")}; files restored`, files: tampered, step: step.idx, severity: "high" });
    res = { ...res, ok: false, errorClass: "permission_denied", output: `${res.output}\n[harness] this action modified ${tampered.join(", ")}, which a previous denial protects. The change was reverted.` };
  }
  if (res.sandboxUnavailable) res.errorClass = "sandbox_unavailable";
  if (res.ok && manifest?.source === "plugin") {
    const oerr = checkOutput(call.tool, res.output, validateArgs);
    if (oerr.length) res = { ...res, ok: false, errorClass: "tool_failure", output: `${res.output}\n[harness] output does not match the tool's declared outputSchema: ${oerr.join("; ")}` };
  }
  await db.insert(toolCalls).values({
    ...base, risk: policy.risk, decision, status: res.ok ? "ok" : "failed", errorClass: res.ok ? null : res.errorClass || "tool_failure", exitCode: res.exitCode ?? null, durationMs: res.durationMs ?? null, sandbox: res.sandbox || null,
    result: { output: res.output, data: res.data, meta: res.meta, files: res.files, exitCode: res.exitCode, ...(res.injection ? { injection: res.injection } : {}) },
  });
  // Untrusted content (web pages, MCP results) that contained instruction-like text: it was neutralised before the
  // model saw it, and the detection is recorded as a security event so it is visible outside this execution.
  const injected = res.injection || (res.data?.injectionDetected ? res.data.injectionMatches || ["pattern"] : null);
  if (injected) await emit(id, "security.injection_detected", { callId, tool: call.tool, step: step.idx, patterns: injected, source: res.data?.url || (manifest?.source === "mcp" ? call.tool : null), handling: "neutralised and passed to the model as untrusted data", severity: "medium" });
  cw.record({ id: callId, step: step.idx, run: runNo, tool: call.tool, args: call.args, meta: call.meta, ok: res.ok, errorClass: res.errorClass, output: res.output, data: res.data });
  if (!res.ok) cw.errors.push({ step: step.idx, tool: call.tool, errorClass: res.errorClass, error: truncate(res.output, 160) });
  else cw.errors = cw.errors.filter((e) => e.tool !== call.tool);
  await emit(id, res.ok ? "tool.finished" : "tool.failed", { callId, tool: call.tool, ok: res.ok, errorClass: res.errorClass || null, exitCode: res.exitCode ?? null, durationMs: res.durationMs, sandbox: res.sandbox, output: truncate(res.output, 2000), step: step.idx, evidenceRef: callId });
  return { ok: res.ok, errorClass: res.errorClass, output: res.output, executed: true };
}

export { assessRisk };

// ------------------------------------------------------------------ denial bookkeeping
function recordDenial(run, call, hash, reason) {
  run.denied.add(hash);
  const eff = actionEffect(call.tool, call.args);
  const add = (e) => {
    if (!["delete", "write", "network"].includes(e.effect) || !e.targets.length) return;
    run.deniedEffects.push({ effect: e.effect, targets: e.targets, tool: call.tool, reason: String(reason).slice(0, 200) });
    if (e.effect === "network") return;
    for (const t of e.targets) guardFile(run, t);
  };
  add(eff);
  if (eff.also) add(eff.also);
}

const GUARD_MAX_BYTES = 2 * 1024 * 1024;
function guardFile(run, rel) {
  if (run.guarded.has(rel)) return;
  const abs = `${run.ex.runDir}/${rel}`;
  try {
    const st = fs.lstatSync(abs);
    if (!st.isFile() || st.size > GUARD_MAX_BYTES) return;
    run.guarded.set(rel, { exists: true, content: fs.readFileSync(abs) });
  } catch {
    run.guarded.set(rel, { exists: false });
  }
}

/** Returns files whose guarded state changed; restores them. */
function checkGuarded(run) {
  const changed = [];
  for (const [rel, g] of run.guarded) {
    const abs = `${run.ex.runDir}/${rel}`;
    let now = null;
    try {
      now = fs.lstatSync(abs).isFile() ? fs.readFileSync(abs) : Buffer.from("<not a regular file>");
    } catch {
      now = null;
    }
    const same = g.exists ? now !== null && Buffer.compare(now, g.content) === 0 : now === null;
    if (same) continue;
    changed.push(rel);
    try {
      if (g.exists) {
        fs.rmSync(abs, { recursive: true, force: true });
        fs.mkdirSync(abs.slice(0, abs.lastIndexOf("/")), { recursive: true });
        fs.writeFileSync(abs, g.content);
      } else fs.rmSync(abs, { recursive: true, force: true });
    } catch (e) {
      log("error", "guard.restore_failed", { id: run.id, rel, error: e.message });
    }
  }
  return changed;
}

/** Used by workers for dead-lettered jobs: the execution cannot be driven any further. */
export async function failExecution(id, reason, errorClass = "infrastructure_failure") {
  await finalize(id, "FAILED", reason, errorClass);
}

/**
 * Plan without executing (CLI `aegisrun plan`): deterministic classification, the model's proposed plan, and the same
 * validation the real run applies. Reads a directory listing only; nothing is executed or copied.
 */
export async function previewPlan({ task, provider, model, sourceDir, workspace }) {
  if (!provider) throw new Error("provider is required");
  const classification = classify(task);
  let listing = "";
  if (sourceDir) {
    const lines = [];
    const walk = (d, depth, prefix) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if ([".git", "node_modules", "__pycache__", ".venv", "venv"].includes(e.name) || /^\.env/.test(e.name) || lines.length > 300) continue;
        lines.push(`${prefix}${e.name}${e.isDirectory() ? "/" : ""}`);
        if (e.isDirectory() && !e.isSymbolicLink() && depth > 1) walk(path.join(d, e.name), depth - 1, prefix + "  ");
      }
    };
    walk(path.resolve(sourceDir), 3, "");
    listing = lines.join("\n");
  } else if (WORKSPACES[workspace]) listing = Object.keys(WORKSPACES[workspace].files).sort().join("\n");
  else throw new Error("sourceDir or a registered workspace is required");
  const adapter = getAdapter(provider, { model });
  let raw = null;
  let source = "model";
  let errors = [];
  try {
    raw = (await adapter.generatePlan({ task, classification, listing, memories: [], tools: catalogFor().map((t) => t.name) })).data;
  } catch (e) {
    errors.push(`model error: ${e.message}`);
  }
  let v = raw ? validatePlan(raw, classification) : { ok: false, errors: [] };
  if (!v.ok) {
    errors = errors.concat(v.errors || []);
    source = "harness template (model plan invalid or unavailable)";
    v = validatePlan({ steps: templatePlan(classification, listing) }, classification);
  }
  const dag = validateDag(v.steps);
  return { classification, source, steps: v.steps, dag, errors, simulated: Boolean(adapter.simulated) };
}

// ------------------------------------------------------------------ rollback and fork

export async function listCheckpoints(id) {
  const rows = await db.select().from(checkpointsTable).where(eq(checkpointsTable.executionId, id)).orderBy(asc(checkpointsTable.createdAt));
  return rows.map((c) => ({ id: c.id, kind: c.kind, stepIdx: c.stepIdx, nextStep: c.state?.nextStep ?? null, workspaceRef: c.state?.workspaceRef || null, tokenCount: c.tokenCount, createdAt: c.createdAt }));
}

async function loadRestorableCheckpoint(id, checkpointId) {
  const rows = await db.select().from(checkpointsTable).where(eq(checkpointsTable.executionId, id)).orderBy(desc(checkpointsTable.createdAt));
  const ck = checkpointId ? rows.find((c) => c.id === checkpointId) : rows.find((c) => c.state?.workspaceRef && ["step", "pause", "rollback", "fork"].includes(c.kind));
  if (!ck) throw new Error(checkpointId ? `checkpoint ${checkpointId} not found for ${id}` : `${id} has no restorable checkpoint`);
  if (!ck.state?.workspaceRef || !ck.state.context) throw new Error(`checkpoint ${ck.id} has no workspace snapshot (it was taken before snapshots existed, or is a ${ck.kind} record)`);
  return ck;
}

/**
 * Roll a PAUSED execution back to an earlier checkpoint: the workspace is restored to that checkpoint's snapshot and
 * execution continues from that step when resumed. Only PAUSED executions can be rolled back (nothing is running).
 */
export async function rollbackExecution(id, checkpointId, actor = { name: "human" }) {
  const ex = await getExecution(id);
  if (!ex) throw new Error("execution not found");
  if (normalizeState(ex.status) !== "PAUSED") throw new Error(`rollback requires a PAUSED execution (current state ${ex.status}); pause it first, or fork it`);
  const ck = await loadRestorableCheckpoint(id, checkpointId);
  const res = restoreWorkspace(ex.runDir, ck.state.workspaceRef);
  const digest = workspaceDigest(ex.runDir);
  const copyId = await saveCheckpoint(id, "rollback", ck.stepIdx, { ...ck.state, rolledBackFrom: ck.id }, ck.tokenCount);
  await db.update(stepsTable).set({ status: "pending", startedAt: null, finishedAt: null }).where(and(eq(stepsTable.executionId, id), sql`${stepsTable.idx} >= ${ck.state.nextStep}`));
  await patchExec(id, { currentStep: ck.state.nextStep });
  await emit(id, "workspace.restored", { checkpointId: ck.id, rollbackCheckpointId: copyId, nextStep: ck.state.nextStep, workspaceRef: ck.state.workspaceRef, restoredFiles: res.restored, removedFiles: res.removed, digest, by: actor.name || "human" });
  return { checkpointId: ck.id, nextStep: ck.state.nextStep, ...res, digest };
}

/**
 * Fork a new execution from a checkpoint of an existing one. The fork gets its own run directory (the checkpoint's
 * workspace on top of the original import), a copy of the ORIGINAL acceptance vault, the plan and context up to that
 * point, and its own audit chain. Approvals are never copied. Optionally a different provider/model.
 */
export async function forkExecution(id, checkpointId = null, { createdBy = null, provider, model, task } = {}) {
  const src = await getExecution(id);
  if (!src) throw new Error("execution not found");
  const st = normalizeState(src.status);
  if (!TERMINAL.has(st) && st !== "PAUSED") throw new Error(`fork requires a finished or PAUSED execution (current state ${src.status})`);
  const ck = await loadRestorableCheckpoint(id, checkpointId);
  const newIdStr = newId("exec");
  const runDir = cloneForFork(src.runDir, ck.state.workspaceRef, newIdStr);
  let vault = null;
  if (src.vault?.dir && fs.existsSync(src.vault.dir)) {
    const dst = src.vault.dir.replace(/[^/\\]+$/, newIdStr);
    fs.cpSync(src.vault.dir, dst, { recursive: true });
    vault = { ...src.vault, dir: dst, copiedFrom: id };
  }
  const prov = provider || src.provider;
  const cfg = { ...src.config, forkedFrom: { execution: id, checkpoint: ck.id, nextStep: ck.state.nextStep } };
  if (provider) Object.assign(cfg, (({ fallbacks, routing }) => ({ fallbacks, routing }))(normaliseModelConfig({ provider, model })));
  await db.insert(executions).values({
    id: newIdStr, kind: src.kind, createdBy, task: task ? String(task).slice(0, 4000) : src.task, workspace: src.workspace, runDir, mode: src.mode, profile: src.profile,
    provider: prov, model: provider ? model || defaultModelFor(prov) : src.model, config: cfg, status: "CREATED", classification: src.classification,
    riskLevel: src.riskLevel, complexity: src.complexity, plan: src.plan, vault,
  });
  const srcSteps = await getSteps(id);
  if (srcSteps.length) {
    await db.insert(stepsTable).values(srcSteps.map((s) => ({
      id: `${newIdStr}_s${s.idx}`, executionId: newIdStr, idx: s.idx, title: s.title, kind: s.kind, description: s.description, dependsOn: s.dependsOn,
      status: s.idx < ck.state.nextStep ? "completed" : "pending", attempts: 0, result: s.idx < ck.state.nextStep ? s.result : null,
    })));
  }
  await saveCheckpoint(newIdStr, "fork", ck.stepIdx, { ...ck.state, forkedFrom: { execution: id, checkpoint: ck.id } }, ck.tokenCount);
  await emit(newIdStr, "execution.created", { task: task || src.task, workspace: src.workspace, mode: src.mode, profile: src.profile, provider: prov, model: provider ? model || defaultModelFor(prov) : src.model, config: cfg });
  await emit(newIdStr, "execution.forked", { from: id, checkpoint: ck.id, nextStep: ck.state.nextStep, workspaceRef: ck.state.workspaceRef, digest: workspaceDigest(runDir), vaultCopied: Boolean(vault) });
  await emit(id, "execution.forked_to", { to: newIdStr, checkpoint: ck.id });
  return { id: newIdStr, from: id, checkpoint: ck.id, nextStep: ck.state.nextStep };
}

function listFilesForEco(root, dir = "", out = [], depth = 0) {
  if (depth > 6 || out.length > 5000) return out;
  for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    if (e.name.startsWith(".") || ["node_modules", "__pycache__", "target"].includes(e.name)) continue;
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (e.isDirectory() && !e.isSymbolicLink()) listFilesForEco(root, rel, out, depth + 1);
    else out.push(rel);
  }
  return out;
}

/**
 * Dependency installation, owned by the harness: the command comes from installPlan() (never from the model), lifecycle
 * scripts are disabled, and it is the ONLY sandboxed command that gets network access. Requires the docker backend.
 */
async function installDependencies(run) {
  for (const step of installPlan(run.ex.runDir)) {
    await emit(run.id, "dependencies.install_started", { ecosystem: step.ecosystem, command: step.argv.join(" "), network: true, scripts: "disabled" });
    const r = await runSandboxed({ argv: step.argv, cwd: run.ex.runDir, network: true, timeoutMs: 600_000, maxOutput: 256 * 1024, diskQuotaMb: 2048 });
    const ok = r.exitCode === 0 && !r.timedOut;
    await emit(run.id, ok ? "dependencies.installed" : "dependencies.install_failed", { ecosystem: step.ecosystem, exitCode: r.exitCode, durationMs: r.durationMs, output: truncate(`${r.stdout}\n${r.stderr}`.trim(), 2000), ...(r.spawnError ? { error: r.spawnError } : {}) });
    if (!ok) run.cw.errors.push({ step: -1, tool: "install", errorClass: "infrastructure_failure", error: `dependency install failed (exit ${r.exitCode})` });
  }
}

// ------------------------------------------------------------------ extensions
let pluginsLoaded = null;
async function ensurePlugins(id) {
  if (!pluginsLoaded) pluginsLoaded = loadPlugins();
  const r = await pluginsLoaded;
  if ((r.loaded.length || r.errors.length) && id) await emit(id, "plugins.loaded", { loaded: r.loaded, errors: r.errors });
  return r;
}

const RISK_ORDER = ["LOW", "MEDIUM", "HIGH", "CRITICAL"];
const maxRiskOf = (a, b) => (RISK_ORDER.indexOf(a) >= RISK_ORDER.indexOf(b) ? a : b);

/** Earlier attempts of an action in this execution, from the event log: [{ callId, outcome }]. */
async function priorAttempts(executionId, actionHash) {
  const evs = await listEvents(executionId, 0);
  const started = evs.filter((e) => e.type === "tool.started" && e.payload.actionHash === actionHash);
  return started.map((e) => {
    const end = evs.find((x) => (x.type === "tool.finished" || x.type === "tool.failed") && x.payload.callId === e.payload.callId);
    return { callId: e.payload.callId, outcome: end ? (end.payload.ok ? "succeeded" : `failed (${end.payload.errorClass})`) : "interrupted (outcome unknown)" };
  });
}
