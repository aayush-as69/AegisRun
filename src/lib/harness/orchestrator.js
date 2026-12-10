// AegisRun orchestrator: owns the state machine, planning, tool authorization, approvals, verification and recovery.
// The model only proposes plans/actions/diagnoses. Every transition below is made by this file.
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { approvals, executions, steps as stepsTable, toolCalls, verifications } from "@/db/schema";
import { emit, aegisState } from "./events.js";
import { newId, sleep, truncate, log, estimateTokens } from "./util.js";
import { classify, templatePlan, validatePlan } from "./plan.js";
import { TOOLS, validateArgs, decide, executeTool, hashAction, affectedFiles, consequencesOf, toolCatalogForModel, assessRisk } from "./tools.js";
import { getAdapter, defaultModelFor } from "./adapters/index.js";
import { ContextWindow, retrieveMemories, saveCheckpoint, latestCheckpoint, saveMemory } from "./memory.js";
import { runVerification, verifyEvidence, failureSignature } from "./verify.js";
import { materialize, WORKSPACES } from "./fixtures.js";
import { buildReport } from "./report.js";

const TERMINAL = new Set(["COMPLETED", "FAILED", "CANCELLED"]);
const TRANSITIONS = {
  PENDING: ["PLANNING", "CANCELLED", "FAILED"],
  PLANNING: ["RUNNING", "FAILED", "CANCELLED"],
  RUNNING: ["VERIFYING", "WAITING_FOR_APPROVAL", "RETRYING", "FAILED", "CANCELLED", "COMPLETED"],
  WAITING_FOR_APPROVAL: ["RUNNING", "FAILED", "CANCELLED"],
  VERIFYING: ["COMPLETED", "RETRYING", "FAILED", "CANCELLED", "RUNNING"],
  RETRYING: ["RUNNING", "FAILED", "CANCELLED"],
};
const MAX_STEP_ACTIONS = 14;
const MAX_CONSECUTIVE_FAILURES = 5;

class Cancelled extends Error {}

// ------------------------------------------------------------------ persistence helpers
export const getExecution = async (id) => (await db.select().from(executions).where(eq(executions.id, id)).limit(1))[0] || null;
const patchExec = (id, patch) => db.update(executions).set(patch).where(eq(executions.id, id));
const getSteps = (id) => db.select().from(stepsTable).where(eq(stepsTable.executionId, id)).orderBy(asc(stepsTable.idx));

/** All state transitions go through here; illegal transitions throw. */
export async function transition(id, to, extra = {}) {
  const ex = await getExecution(id);
  if (!ex) throw new Error("execution not found");
  if (ex.status === to) return ex;
  const resume = to === "RUNNING" && !TERMINAL.has(ex.status);
  if (!resume && !(TRANSITIONS[ex.status] || []).includes(to)) throw new Error(`illegal state transition ${ex.status} -> ${to}`);
  await patchExec(id, { status: to, ...extra, ...(TERMINAL.has(to) ? { finishedAt: new Date() } : {}) });
  await emit(id, "state.changed", { from: ex.status, to, status: to });
  return ex;
}

// ------------------------------------------------------------------ creation / control
export async function createExecution(input) {
  const id = newId("exec");
  const ws = WORKSPACES[input.workspace];
  if (!ws) throw new Error(`workspace '${input.workspace}' is not an authorized workspace`);
  const provider = input.provider || "mock";
  const mode = ["observe", "assisted", "autonomous"].includes(input.mode) ? input.mode : "assisted";
  const profile = ["strict", "standard", "research"].includes(input.profile) ? input.profile : "standard";
  const runDir = materialize(id, input.workspace);
  const config = {
    retryLimit: Math.min(Math.max(Number(input.retryLimit ?? 3), 0), 8),
    tokenBudget: Math.min(Math.max(Number(input.tokenBudget ?? 6000), 800), 200000),
    verifyCommands: (input.verifyCommands || []).slice(0, 5),
    approvalTimeoutMs: input.approvalTimeoutMs ?? 30 * 60 * 1000,
    backoffBaseMs: input.backoffBaseMs ?? 150,
    adapterOptions: { quirks: input.quirks || [], ...(input.adapterOptions || {}) },
  };
  await db.insert(executions).values({
    id, kind: input.kind || "task", task: String(input.task).slice(0, 4000), workspace: input.workspace, runDir, mode, profile,
    provider, model: input.model || defaultModelFor(provider), config, status: "PENDING",
  });
  await emit(id, "execution.created", { task: input.task, workspace: input.workspace, mode, profile, provider, model: input.model || defaultModelFor(provider), config });
  return id;
}

export function startExecution(id) {
  const st = aegisState();
  if (st.running.has(id)) return st.running.get(id);
  const p = runExecution(id)
    .catch(async (e) => {
      log("error", "orchestrator.crash", { id, error: String(e?.stack || e) });
      try {
        await finalize(id, "FAILED", `orchestrator error: ${e.message}`, "infrastructure_failure");
      } catch {}
    })
    .finally(() => st.running.delete(id));
  st.running.set(id, p);
  return p;
}

export const isRunning = (id) => aegisState().running.has(id);

export async function cancelExecution(id, reason = "cancelled by user") {
  const ex = await getExecution(id);
  if (!ex || TERMINAL.has(ex.status)) return false;
  await db.update(approvals).set({ status: "cancelled", decidedBy: "system", decisionNote: reason, decidedAt: new Date() }).where(and(eq(approvals.executionId, id), eq(approvals.status, "pending")));
  if (!isRunning(id)) {
    await finalize(id, "CANCELLED", reason);
  } else {
    await patchExec(id, { error: reason });
    await emit(id, "execution.cancel_requested", { reason });
  }
  return true;
}

/** Resume an interrupted execution from its latest checkpoint (also used after process restart). */
export async function resumeExecution(id) {
  const ex = await getExecution(id);
  if (!ex || TERMINAL.has(ex.status) || isRunning(id)) return false;
  startExecution(id);
  return true;
}

let booted = false;
export async function bootRecovery() {
  if (booted) return;
  booted = true;
  if (process.env.AEGIS_AUTO_RESUME === "0") return;
  const rows = await db.select({ id: executions.id }).from(executions).where(inArray(executions.status, ["PLANNING", "RUNNING", "VERIFYING", "RETRYING", "WAITING_FOR_APPROVAL"]));
  for (const r of rows) {
    await emit(r.id, "execution.recovered_after_restart", { note: "process restart detected; resuming from latest checkpoint" });
    startExecution(r.id);
  }
}

// ------------------------------------------------------------------ approvals
export async function decideApproval(approvalId, decision, note = "", modifiedArgs = null) {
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
  await db.update(approvals).set({ status, ...(modifiedArgs ? { modifiedArgs } : {}), decidedBy: "human", decisionNote: String(note).slice(0, 500), decidedAt: new Date() }).where(and(eq(approvals.id, approvalId), eq(approvals.status, "pending")));
  await emit(ap.executionId, "approval.decided", { approvalId, tool: ap.tool, actionHash: ap.actionHash, decision: status, decidedBy: "human", note, ...(newHash ? { modifiedArgs, newActionHash: newHash } : {}) });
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
  if (before === 0 && run.waiting > 0) await transition(run.id, "WAITING_FOR_APPROVAL").catch(() => {});
  if (before > 0 && run.waiting === 0) await transition(run.id, "RUNNING").catch(() => {});
}

// ------------------------------------------------------------------ model calls (traced)
async function callModel(run, method, ctx, extra) {
  const started = Date.now();
  try {
    const out = method === "generateAction" ? await run.adapter.generateAction(ctx, extra) : await run.adapter[method](ctx);
    const usage = out.usage || { input: estimateTokens(ctx), output: estimateTokens(out.data), estimated: true };
    await db.update(executions).set({ tokensIn: sql`${executions.tokensIn} + ${usage.input || 0}`, tokensOut: sql`${executions.tokensOut} + ${usage.output || 0}` }).where(eq(executions.id, run.id));
    await emit(run.id, "model.call", { method, provider: run.ex.provider, model: run.ex.model, latencyMs: Date.now() - started, usage, simulated: Boolean(run.adapter.simulated), summary: summarizeModelOutput(method, out.data) });
    return out.data;
  } catch (e) {
    await emit(run.id, "model.error", { method, provider: run.ex.provider, errorClass: "planning_failure", error: e.message });
    const err = new Error(`model call ${method} failed: ${e.message}`);
    err.errorClass = "planning_failure";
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
async function runExecution(id) {
  const ex = await getExecution(id);
  if (!ex || TERMINAL.has(ex.status)) return;
  const cfg = ex.config;
  const adapter = getAdapter(ex.provider, { model: ex.model, ...(cfg.adapterOptions || {}) });
  const run = { id, ex, cfg, adapter, cw: null, steps: [], stepRuns: {}, retries: 0, lastSig: null, denied: new Set(), waiting: 0, infraRetries: 0 };
  if (!ex.startedAt) await patchExec(id, { startedAt: new Date() });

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
    } else {
      run.cw = new ContextWindow({ budget: cfg.tokenBudget, task: ex.task, workspace: ex.workspace, classification: ex.classification, plan: run.steps.map(planView) });
    }
    run.cw.pending = [];
    await db.update(approvals).set({ status: "cancelled", decidedBy: "system", decisionNote: "superseded after restart", decidedAt: new Date() }).where(and(eq(approvals.executionId, id), eq(approvals.status, "pending"), sql`${approvals.toolCallId} is null`));
    await emit(id, "execution.resumed", { fromStep: stepIdx, checkpoint: ck?.id || null });
    await transition(id, "RUNNING");
  } else {
    await plan(run);
  }
  await loop(run, stepIdx);
}

const planView = (s) => ({ idx: s.idx, title: s.title, kind: s.kind, status: s.status });

async function plan(run) {
  const { id, ex, cfg } = run;
  await transition(id, "PLANNING");
  const classification = classify(ex.task);
  await patchExec(id, { classification, riskLevel: classification.risk, complexity: classification.complexity });
  run.ex.classification = classification;
  await emit(id, "task.classified", { ...classification, note: "classification is deterministic and harness-owned" });
  const listing = (await executeTool("list_dir", { depth: 3 }, { root: ex.runDir })).output;
  await emit(id, "workspace.inspected", { entries: listing.split("\n").length, sandbox: "host-confined" });
  run.cw = new ContextWindow({ budget: cfg.tokenBudget, task: ex.task, workspace: ex.workspace, classification, listing });
  const mem = await retrieveMemories(ex.workspace, ex.task, { k: 4, maxTokens: Math.floor(cfg.tokenBudget * 0.15) });
  run.cw.retrieved = mem;
  if (mem.length) await emit(id, "memory.retrieved", { count: mem.length, ids: mem.map((m) => m.id), scores: mem.map((m) => m.score) });

  let valid = null;
  for (let attempt = 0; attempt < 2 && !valid; attempt++) {
    try {
      const raw = await callModel(run, "generatePlan", { task: ex.task, classification, listing, memories: mem, tools: toolCatalogForModel().map((t) => t.name) });
      const v = validatePlan(raw, classification);
      if (v.ok) valid = v.steps;
      else await emit(id, "plan.invalid", { attempt, errorClass: "planning_failure", errors: v.errors });
    } catch {
      /* model error already traced */
    }
  }
  if (!valid) {
    await emit(id, "plan.fallback", { errorClass: "planning_failure", note: "model produced no valid plan; harness template plan used" });
    valid = validatePlan({ steps: templatePlan(classification, listing) }, classification).steps;
  }
  const rows = valid.map((s, idx) => ({ id: `${id}_s${idx}`, executionId: id, idx, title: s.title, kind: s.kind, description: s.description, dependsOn: s.dependsOn, status: "pending" }));
  await db.insert(stepsTable).values(rows);
  await patchExec(id, { plan: valid });
  run.steps = await getSteps(id);
  run.cw.plan = run.steps.map(planView);
  await emit(id, "plan.created", { steps: valid });
  await transition(id, "RUNNING");
}

async function checkCancel(run) {
  const ex = await getExecution(run.id);
  if (TERMINAL.has(ex.status)) throw new Cancelled();
  if (ex.error && /cancel/i.test(ex.error) && ex.status !== "FAILED") throw new Cancelled();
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
        const state = { context: run.cw, nextStep: i, stepRuns: run.stepRuns, retries: run.retries, lastSig: run.lastSig };
        const ckId = await saveCheckpoint(id, "step", i, JSON.parse(JSON.stringify(state)), run.cw.tokens());
        await emit(id, "checkpoint.saved", { checkpointId: ckId, nextStep: i, contextTokens: run.cw.tokens() });
        await patchExec(id, { currentStep: i, contextTokens: run.cw.tokens() });
        continue;
      }
      const step = group[failedAt];
      const next = await recover(run, step, outcomes[failedAt].failure);
      if (next === null) return;
      i = next;
    }
    await finalize(id, "COMPLETED");
  } catch (e) {
    if (e instanceof Cancelled) {
      const ex = await getExecution(id);
      if (!TERMINAL.has(ex.status)) await finalize(id, "CANCELLED", ex.error || "cancelled");
      else if (!ex.report) await patchExec(id, { report: await buildReport(id) });
      return;
    }
    throw e;
  }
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
  let diagnosis = { rootCause: failure.summary, affectedFiles: [] };
  let rec = { strategy: repeated ? "stop" : "revise_and_retry", notes: "" };
  try {
    diagnosis = await callModel(run, "diagnoseFailure", { step: planView(step), failure: { kind, validators: failure.validators, toolError: failure.toolError }, attempt: run.retries });
    await emit(id, "failure.diagnosed", { step: step.idx, errorClass: kind, rootCause: diagnosis.rootCause, affectedFiles: diagnosis.affectedFiles, summary: diagnosis.summary });
    rec = await callModel(run, "proposeRecovery", { diagnosis, attempt: run.retries, retryLimit: cfg.retryLimit, repeated, errorClass: kind });
  } catch {
    rec = { strategy: "stop", notes: "model unavailable for diagnosis" };
  }
  if (repeated) return fail(run, `identical failure repeated after a recovery attempt (signature ${sig.slice(0, 8)}); stopping because further automated recovery is unsafe`, kind);
  if (run.retries > cfg.retryLimit) return fail(run, `retry limit (${cfg.retryLimit}) exhausted: ${failure.summary}`, kind);
  if (rec.strategy === "stop") return fail(run, `model recommended stopping: ${rec.notes}`, kind);

  await transition(id, "RETRYING");
  const transient = kind === "infrastructure_failure";
  const backoff = Math.min(cfg.backoffBaseMs * 2 ** (run.retries - 1) * (transient ? 4 : 1), 5000);
  await emit(id, "recovery.scheduled", { retry: run.retries, strategy: rec.strategy, notes: rec.notes, backoffMs: backoff, errorClass: kind });
  await sleep(backoff);
  await checkCancel(run);
  await transition(id, "RUNNING");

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
  if (!ex || TERMINAL.has(ex.status)) return;
  const patch = {};
  if (reason) patch.error = reason;
  if (status === "COMPLETED" && ex.retryCount > 0) patch.recovered = 1;
  await transition(id, status, patch);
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
      gen = await callModel(run, "generateAction", ctx, sel.tool);
    } catch (e) {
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
  if (step.kind === "baseline") {
    const results = await verifyRound(run, step, attempt, { baseline: true });
    const failing = results.filter((r) => !r.passed);
    cw.failureText = failing.map((r) => `[${r.type}] ${truncate(r.output, 700)}`).join("\n");
    cw.baselineFailures = failing.map((r) => ({ type: r.type, summary: truncate(r.output.split("\n")[0], 160) }));
    await emit(id, "baseline.captured", { failing: failing.map((f) => f.type), passing: results.filter((r) => r.passed).map((r) => r.type) });
  }
  if (step.kind === "verify") {
    await transition(id, "VERIFYING");
    let results = await verifyRound(run, step, attempt, {});
    if (run.ex.classification?.type !== "repo" && run.ex.classification?.type) {
      const calls = await db.select().from(toolCalls).where(eq(toolCalls.executionId, id));
      const ev = verifyEvidence(calls, run.ex.classification);
      results = results.concat(await persistVerification(run, step, attempt, ev));
    }
    const failing = results.filter((r) => !r.passed);
    if (failing.length) {
      await transition(id, "RUNNING");
      cw.failureText = failing.map((r) => `[${r.type}] ${truncate(r.output, 700)}`).join("\n");
      const infra = failing.some((f) => f.infrastructure);
      return stepFailed(run, step, {
        kind: infra ? "infrastructure_failure" : "validation_failure", validators: failing.map((f) => ({ type: f.type, output: f.output })),
        summary: `${failing.length} verification(s) failed: ${failing.map((f) => f.type).join(", ")}`, text: cw.failureText, signature: failureSignature(results),
      });
    }
    cw.failureText = "";
    cw.errors = [];
    await transition(id, "RUNNING");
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
    step: { ...sv, description: step.description },
    stepActions,
    allActions: run.cw.ledger,
    attempt,
    workspace: run.ex.workspace,
    tools: toolCatalogForModel(),
    mode: run.ex.mode,
  };
}

async function verifyRound(run, step, attempt, { baseline = false }) {
  const results = await runVerification({ root: run.ex.runDir, config: run.cfg });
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

  const policy = decide({ tool: call.tool, args: call.args, mode: ex.mode, profile: ex.profile });
  const hash = hashAction(call.tool, call.args);
  if (policy.action === "deny") {
    const again = run.denied.has(hash);
    run.denied.add(hash);
    return blocked("denied", "permission_denied", again ? `repeated denied action not retried: ${policy.reason}` : policy.reason, policy.risk);
  }
  if (run.denied.has(hash)) return blocked("denied", "permission_denied", "this exact action was already rejected; it will not be re-requested", policy.risk);

  let decision = "allow";
  if (policy.action === "approve") {
    await emit(id, "tool.awaiting_approval", { callId, tool: call.tool, risk: policy.risk, step: step.idx });
    const res = await requestApproval(run, step, { ...call, id: callId }, policy);
    if (res.decision === "modification_requested" && res.modifiedArgs && (call.modRound || 0) < 3) {
      // Reviewer edited the arguments. The original approval never covers the edited action:
      // run the full pipeline again (schema, policy, escalation) so a fresh approval binds to the new hash.
      run.denied.add(hash);
      await emit(id, "approval.modified", { tool: call.tool, originalHash: hash, newHash: hashAction(call.tool, res.modifiedArgs), step: step.idx, note: res.note });
      return runAction(run, step, { ...call, args: res.modifiedArgs, modRound: (call.modRound || 0) + 1, rationale: `${call.rationale} [arguments modified by reviewer${res.note ? `: ${res.note}` : ""}]` }, attempt, runNo);
    }
    if (res.decision !== "approved") {
      run.denied.add(hash);
      const msg = res.decision === "modification_requested" ? `human requested modification: ${res.note || "(no note)"}. Propose a new action; it will need fresh approval.` : `action ${res.decision} by human${res.note ? `: ${res.note}` : ""}`;
      return blocked("denied", "permission_denied", msg, policy.risk);
    }
    decision = "approved";
  }

  await emit(id, "tool.started", { callId, tool: call.tool, args: call.args, risk: policy.risk, decision, step: step.idx, rationale: call.rationale, provider: ex.provider, model: ex.model });
  const res = await executeTool(call.tool, call.args, { root: ex.runDir, timeoutMs: 60000, maxOutput: 12000 });
  await db.insert(toolCalls).values({
    ...base, risk: policy.risk, decision, status: res.ok ? "ok" : "failed", errorClass: res.ok ? null : res.errorClass || "tool_failure", exitCode: res.exitCode ?? null, durationMs: res.durationMs ?? null, sandbox: res.sandbox || null,
    result: { output: res.output, data: res.data, meta: res.meta, files: res.files, exitCode: res.exitCode },
  });
  cw.record({ id: callId, step: step.idx, run: runNo, tool: call.tool, args: call.args, meta: call.meta, ok: res.ok, errorClass: res.errorClass, output: res.output, data: res.data });
  if (!res.ok) cw.errors.push({ step: step.idx, tool: call.tool, errorClass: res.errorClass, error: truncate(res.output, 160) });
  else cw.errors = cw.errors.filter((e) => e.tool !== call.tool);
  await emit(id, res.ok ? "tool.finished" : "tool.failed", { callId, tool: call.tool, ok: res.ok, errorClass: res.errorClass || null, exitCode: res.exitCode ?? null, durationMs: res.durationMs, sandbox: res.sandbox, output: truncate(res.output, 2000), step: step.idx, evidenceRef: callId });
  return { ok: res.ok, errorClass: res.errorClass, output: res.output, executed: true };
}

export { assessRisk };
