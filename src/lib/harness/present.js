// Presentation layer: maps persisted harness rows to the shapes the UI consumes.
// Pure functions only (no DB access) so they are unit-testable.
import { describeEvent } from "../describe.js";

const RISK_ORDER = { LOW: 0, MEDIUM: 1, HIGH: 2, CRITICAL: 3 };
const maxRisk = (a, b) => ((RISK_ORDER[b] ?? 0) > (RISK_ORDER[a] ?? 0) ? b : a);
const iso = (d) => (d ? new Date(d).toISOString() : null);
const durationOf = (e) => (e.finishedAt && e.startedAt ? new Date(e.finishedAt).getTime() - new Date(e.startedAt).getTime() : null);

import { ACTIVE as ACTIVE_STATES } from "./state-machine.js";

export const ACTIVE = new Set([...ACTIVE_STATES, "CREATED", "PENDING"]);

export function publicExecution(e, extra = {}) {
  const cfg = e.config || {};
  const cls = e.classification || {};
  return {
    id: e.id,
    kind: e.kind,
    task: e.task,
    taskType: cls.type || null,
    complexity: e.complexity,
    mode: e.mode,
    permissionProfile: e.profile,
    workspace: e.workspace,
    provider: e.provider,
    model: e.model,
    mockMode: e.provider === "mock",
    status: e.status,
    riskLevel: e.riskLevel,
    retries: e.retryCount,
    retryLimit: cfg.retryLimit ?? 3,
    recovered: Boolean(e.recovered),
    tokensUsed: (e.tokensIn || 0) + (e.tokensOut || 0),
    tokenBudget: cfg.tokenBudget ?? 6000,
    contextTokens: e.contextTokens || 0,
    verifyCommands: cfg.verifyCommands || [],
    approvalTimeoutMs: cfg.approvalTimeoutMs ?? 30 * 60 * 1000,
    currentStep: e.currentStep,
    error: e.error || null,
    finalSummary: e.summary || null,
    createdAt: iso(e.createdAt),
    startedAt: iso(e.startedAt),
    completedAt: iso(e.finishedAt),
    durationMs: durationOf(e),
    ...extra,
  };
}

export function publicStep(s, calls = []) {
  const mine = calls.filter((c) => c.stepId === s.id);
  const result = s.result || {};
  return {
    id: s.id,
    stepIndex: s.idx,
    title: s.title,
    kind: s.kind,
    tool: s.kind,
    description: s.description,
    dependsOn: s.dependsOn || [],
    status: String(s.status || "pending").toUpperCase(),
    riskLevel: mine.reduce((r, c) => maxRisk(r, c.risk), "LOW"),
    attempts: s.attempts,
    retries: Math.max(0, (s.attempts || 1) - 1),
    toolCallCount: mine.length,
    outputSummary: result.summary || null,
    error: result.failure || null,
    errorClass: result.errorClass || null,
    startedAt: iso(s.startedAt),
    completedAt: iso(s.finishedAt),
    durationMs: durationOf(s),
  };
}

export function publicToolCall(c) {
  const r = c.result || {};
  return {
    id: c.id,
    stepId: c.stepId,
    tool: c.tool,
    args: c.args,
    rationale: c.rationale,
    riskLevel: c.risk,
    permission: c.decision,
    status: c.status === "blocked" ? "denied" : c.status,
    rawStatus: c.status,
    errorClass: c.errorClass,
    exitCode: c.exitCode,
    latencyMs: c.durationMs,
    sandbox: c.sandbox,
    attempt: c.attempt,
    evidenceId: c.id,
    observation: Boolean(c.meta?.observation),
    output: r.output ?? null,
    integration: r.meta?.source ? { source: r.meta.source, endpoint: r.meta.endpoint, mock: Boolean(r.meta.mock), provenance: r.meta.provenance || null, latencyMs: r.meta.latencyMs ?? null, attempts: r.meta.attempts ?? null } : null,
    injectionDetected: Boolean(r.data?.injectionDetected),
    injectionMatches: r.data?.injectionMatches || [],
    createdAt: iso(c.createdAt),
  };
}

export function publicVerification(v) {
  return {
    id: v.id,
    kind: v.type,
    command: v.validator,
    passed: v.passed,
    exitCode: v.exitCode,
    attempt: v.attempt,
    durationMs: v.durationMs,
    evidenceRef: v.id,
    output: v.output,
    createdAt: iso(v.createdAt),
  };
}

export function publicApproval(a, exec = null) {
  const timeoutMs = exec?.config?.approvalTimeoutMs ?? 30 * 60 * 1000;
  const requestedAt = iso(a.createdAt);
  return {
    id: a.id,
    executionId: a.executionId,
    tool: a.tool,
    action: a.tool,
    riskLevel: a.risk,
    status: a.status,
    reason: a.reason,
    consequences: a.consequences,
    affectedFiles: a.files || [],
    command: a.command,
    args: a.args,
    argsHash: a.actionHash,
    modifiedArgs: a.modifiedArgs || null,
    decidedBy: a.decidedBy,
    decisionNote: a.decisionNote,
    requestedAt,
    decidedAt: iso(a.decidedAt),
    expiresAt: requestedAt ? new Date(new Date(requestedAt).getTime() + timeoutMs).toISOString() : null,
    execution: exec ? { id: exec.id, task: exec.task, mode: exec.mode, workspace: exec.workspace, status: exec.status } : null,
  };
}

export function publicEvent(e) {
  return { id: e.seq, seq: e.seq, type: e.type, message: describeEvent(e), payload: e.payload, createdAt: e.ts, hash: e.hash };
}

export function buildPlan(ex, events) {
  if (!Array.isArray(ex.plan)) return null;
  const created = events.find((e) => e.type === "plan.created");
  const fellBack = events.some((e) => e.type === "plan.fallback");
  const invalid = events.filter((e) => e.type === "plan.invalid");
  const cls = ex.classification || {};
  return {
    taskType: cls.type || null,
    risk: cls.risk || ex.riskLevel,
    complexity: cls.complexity || ex.complexity,
    needsCrustdata: Boolean(cls.needsCrustdata),
    needsOlostep: Boolean(cls.needsOlostep),
    source: fellBack ? "harness template (model plan unusable)" : "model plan, validated by harness",
    generatedAt: created?.ts || null,
    rejectedModelPlans: invalid.length,
    steps: ex.plan.map((s, i) => ({ index: i, title: s.title, kind: s.kind, description: s.description, dependsOn: s.dependsOn || [] })),
  };
}

export function chainView(chain, events) {
  return {
    intact: Boolean(chain?.valid),
    events: events.length,
    head: events.length ? events[events.length - 1].hash : null,
    issues: chain?.valid ? [] : [chain?.reason || "chain verification failed"].filter(Boolean),
    raw: chain || null,
  };
}
