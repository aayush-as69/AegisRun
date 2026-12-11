// Context Inspector: a compact, persisted profile of what each model call was given. Sizes are measured on the exact
// object a real provider receives (wirePayload), section by section; content is summarised, never stored in full.
import { wirePayload } from "./adapters/index.js";
import { estimateTokens, truncate } from "./util.js";

// Sections a reader cares about, in display order; anything else is grouped as "other".
export const SECTIONS = [
  ["objective", "Task"],
  ["classification", "Classification"],
  ["plan", "Plan"],
  ["step", "Current step"],
  ["currentStep", "Current step (view)"],
  ["history", "Compacted history"],
  ["recentActions", "Recent actions"],
  ["stepActions", "This step's actions"],
  ["ledger", "Action ledger (last 40)"],
  ["activeErrors", "Active errors"],
  ["failureText", "Failure evidence"],
  ["retrievedMemories", "Retrieved memories"],
  ["listing", "Workspace listing"],
  ["tools", "Tool catalog"],
  ["pendingApprovals", "Pending approvals"],
];
const KNOWN = new Set(SECTIONS.map(([k]) => k));

const size = (v) => (v === undefined || v === null || v === "" || (Array.isArray(v) && !v.length) ? 0 : estimateTokens(typeof v === "string" ? v : JSON.stringify(v)));

/** @param ctx the context object passed to the adapter; @param budget the execution's context budget in tokens. */
export function contextProfile(ctx, { budget = null, compactions = 0 } = {}) {
  const wire = wirePayload(ctx);
  const sections = [];
  let other = 0;
  for (const [key, value] of Object.entries(wire)) {
    const t = size(value);
    if (KNOWN.has(key)) {
      if (t) sections.push({ key, label: SECTIONS.find(([k]) => k === key)[1], tokens: t, items: Array.isArray(value) ? value.length : undefined });
    } else other += t;
  }
  sections.sort((a, b) => SECTIONS.findIndex(([k]) => k === a.key) - SECTIONS.findIndex(([k]) => k === b.key));
  if (other) sections.push({ key: "other", label: "Other fields", tokens: other });
  const total = sections.reduce((a, s) => a + s.tokens, 0);
  const history = Array.isArray(wire.history) ? wire.history : [];
  return {
    total,
    budget,
    // The budget governs the working context (compaction target). The tool catalog and ledger ride along on top.
    overBudget: budget ? total > budget : false,
    compactions,
    sections,
    details: {
      step: wire.step ? { idx: wire.step.idx, title: truncate(String(wire.step.title || ""), 120), kind: wire.step.kind } : null,
      attempt: wire.attempt ?? null,
      retrievedMemories: (wire.retrievedMemories || []).map((m) => ({ id: m.id, kind: m.kind, score: typeof m.score === "number" ? Math.round(m.score * 100) / 100 : undefined })).slice(0, 10),
      historySummaries: history.length,
      historyEvidenceRefs: history.reduce((a, h) => a + (h.evidence?.length || 0), 0),
      recentActionIds: (wire.recentActions || []).map((a) => a.id).slice(-10),
      compactedActionsInLedger: (wire.ledger || []).length && Array.isArray(ctx?.allActions) ? ctx.allActions.filter((a) => a.compacted).length : 0,
      ledgerEntries: (wire.ledger || []).length,
      ledgerDropped: Array.isArray(ctx?.allActions) ? Math.max(0, ctx.allActions.length - 40) : 0,
      toolsOffered: (wire.tools || []).map((t) => t.name).slice(0, 60),
      failureEvidence: wire.failureText ? truncate(String(wire.failureText), 400) : "",
    },
  };
}

/** Model calls and compactions of one execution, oldest first, from the hash-chained event log. */
export async function contextTimeline(executionId, ex) {
  const { pool } = await import("../../db/index.js");
  const rows = (await pool.query("SELECT seq, type, payload, ts FROM events WHERE execution_id = $1 AND type = ANY($2) ORDER BY seq", [executionId, ["model.call", "model.error", "context.compacted"]])).rows;
  const calls = rows
    .filter((r) => r.type !== "context.compacted")
    .map((r) => ({ seq: r.seq, ts: r.ts.toISOString(), ok: r.type === "model.call", method: r.payload.method, role: r.payload.role || null, provider: r.payload.provider, model: r.payload.model, usage: r.payload.usage || null, latencyMs: r.payload.latencyMs ?? null, summary: r.payload.summary || r.payload.error || "", simulated: Boolean(r.payload.simulated), context: r.payload.context || null }));
  const compactions = rows.filter((r) => r.type === "context.compacted").map((r) => ({ seq: r.seq, ts: r.ts.toISOString(), before: r.payload.before, after: r.payload.after, compactedActions: r.payload.compactedActions, preserved: r.payload.preserved, checkpointId: r.payload.checkpointId || null }));
  return {
    budget: ex?.config?.tokenBudget ?? null,
    profiled: calls.filter((c) => c.context).length,
    calls,
    compactions,
    note: "Section sizes are estimated tokens (about 4 characters per token) of the exact JSON a real provider receives. Calls recorded before the inspector existed have no profile.",
  };
}
