// Pure (server + client safe) event -> human-readable sentence.
const fmtMs = (ms) => (ms == null ? "—" : ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`);

export function describeEvent(e) {
  const p = e.payload || {};
  switch (e.type) {
    case "execution.created": return `Execution created (${p.mode} mode, ${p.provider}/${p.model})`;
    case "vault.created": return `Acceptance oracle sealed outside the workspace (${(p.protectedFiles || []).length} protected file(s))`;
    case "sandbox.selected": return `Sandbox: ${p.backend}${p.secure ? "" : " (UNSAFE development mode)"}, network ${p.networkIsolation}`;
    case "sandbox.unavailable": return `Blocked: no secure sandbox (${(p.reasons || []).join("; ")})`;
    case "acceptance.evaluated": return p.passed ? "Acceptance gate passed on recorded evidence" : `Acceptance gate failed: ${(p.reasons || []).join("; ")}`;
    case "security.bypass_blocked": return `Denial bypass blocked: ${p.reason}`;
    case "budget.exceeded": return `Token budget exhausted (${p.tokens} > ${p.limit})`;
    case "execution.pause_requested": return "Pause requested; the worker pauses at the next step boundary";
    case "state.changed": return `State: ${p.from} → ${p.to}`;
    case "task.classified": return `Task classified: ${p.type}, risk ${p.risk}, complexity ${p.complexity}${p.needsCrustdata ? ", needs Crustdata" : ""}${p.needsOlostep ? ", needs Olostep" : ""}`;
    case "workspace.inspected": return `Workspace inspected (${p.entries} entries)`;
    case "memory.retrieved": return `Retrieved ${p.count} relevant long-term memories`;
    case "plan.created": return `Plan created with ${p.steps?.length} steps`;
    case "plan.invalid": return `Model plan rejected (planning failure): ${(p.errors || []).join("; ")}`;
    case "plan.fallback": return "Model produced no valid plan — harness template plan used";
    case "model.call": return `${p.method} · ${p.provider}/${p.model} · ${fmtMs(p.latencyMs)} · ${p.usage?.input ?? 0}+${p.usage?.output ?? 0} tok${p.usage?.estimated ? " (est.)" : ""} — ${p.summary || ""}`;
    case "model.error": return `Model error in ${p.method}: ${p.error}`;
    case "step.started": return `Step ${p.step + 1} started: ${p.title}${p.attempt ? ` (attempt ${p.attempt + 1})` : ""}`;
    case "step.completed": return `Step ${p.step + 1} completed (${p.actions} actions)`;
    case "step.failed": return `Step ${p.step + 1} failed [${p.errorClass}]: ${p.summary}`;
    case "tool.started": return `${p.tool} (${p.risk}${p.decision === "approved" ? ", human-approved" : ""}) — ${p.rationale || ""}`;
    case "tool.finished": return `${p.tool} ok · ${fmtMs(p.durationMs)}${p.exitCode != null ? ` · exit ${p.exitCode}` : ""}`;
    case "tool.failed": return `${p.tool} failed [${p.errorClass}]${p.exitCode != null ? ` · exit ${p.exitCode}` : ""}`;
    case "tool.blocked": return `Harness blocked ${p.tool} [${p.decision}/${p.errorClass}]: ${String(p.reason).slice(0, 160)}`;
    case "tool.awaiting_approval": return `${p.tool} (${p.risk}) is waiting for human approval`;
    case "approval.requested": return `Approval requested for ${p.tool} (${p.risk}), action hash ${String(p.actionHash).slice(0, 10)}…`;
    case "approval.modified": return `Reviewer edited ${p.tool} arguments — fresh approval required (hash ${String(p.originalHash).slice(0, 10)}… → ${String(p.newHash).slice(0, 10)}…)`;
    case "approval.decided": return `Approval ${p.decision} by ${p.decidedBy}${p.note ? `: ${p.note}` : ""}`;
    case "verification.finished": return `Verification ${p.type} ${p.passed ? "PASSED" : "FAILED"}${p.baseline ? " (baseline)" : ""} · exit ${p.exitCode}`;
    case "baseline.captured": return `Baseline captured — failing: ${(p.failing || []).join(", ") || "none"}`;
    case "failure.detected": return `Failure detected [${p.errorClass}] retry ${p.retry}${p.repeated ? " — REPEATED" : ""}: ${p.summary}`;
    case "failure.diagnosed": return `Diagnosis: ${String(p.rootCause).slice(0, 200)}`;
    case "recovery.scheduled": return `Recovery: ${p.strategy} after ${p.backoffMs}ms backoff`;
    case "context.compacted": return `Context compacted: ${p.before} → ${p.after} tokens (budget ${p.budget}); ${p.compactedActions} outputs folded`;
    case "checkpoint.saved": return `Checkpoint saved (next step ${p.nextStep + 1}, context ${p.contextTokens} tok)`;
    case "report.generated": return "Report composed from recorded evidence";
    case "execution.resumed": return `Resumed from checkpoint (next step ${p.fromStep + 1})`;
    case "execution.recovered_after_restart": return "Process restart detected — resuming from latest checkpoint";
    case "execution.cancel_requested": return `Cancellation requested: ${p.reason}`;
    case "execution.finished": return `Execution ${p.status}${p.reason ? `: ${p.reason}` : ""}`;
    default: return e.type;
  }
}

