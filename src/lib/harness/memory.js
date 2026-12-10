// Context & memory engine: token budgeting, compaction, relevance-scored retrieval, long-term memory, checkpoints.
import { and, desc, eq, inArray } from "drizzle-orm";
import { db } from "../../db/index.js";
import { checkpoints, memories } from "../../db/schema.js";
import { estimateTokens, newId, truncate } from "./util.js";

const trimArgs = (args) => {
  const o = {};
  for (const [k, v] of Object.entries(args || {})) o[k] = typeof v === "string" && v.length > 300 ? v.slice(0, 300) + "…" : v;
  return o;
};

export class ContextWindow {
  constructor(init = {}) {
    this.budget = 6000;
    this.task = "";
    this.workspace = "";
    this.classification = null;
    this.plan = []; // [{idx,title,kind,status}]
    this.ledger = []; // every executed/blocked action; outputs are dropped on compaction, evidence ids remain
    this.summaries = []; // compacted history
    this.compactions = [];
    this.errors = []; // active (unresolved) errors
    this.pending = []; // pending approvals
    this.retrieved = []; // long-term memories retrieved for the current step
    this.listing = "";
    this.failureText = "";
    this.baselineFailures = [];
    this.run = 0;
    Object.assign(this, init);
  }

  static fromJSON(o) {
    return new ContextWindow(o || {});
  }

  outputCap() {
    return Math.min(3000, Math.max(400, Math.floor(this.budget * 0.08 * 4)));
  }

  record(e) {
    this.ledger.push({
      id: e.id, step: e.step, run: e.run, tool: e.tool, args: trimArgs(e.args), ok: e.ok, errorClass: e.errorClass || null,
      output: truncate(e.output || "", this.outputCap()), data: e.data && e.tool.startsWith("olostep_search") ? e.data : undefined,
      meta: e.meta || undefined, ts: new Date().toISOString(),
    });
  }

  stepActions(step, run) {
    return this.ledger.filter((a) => a.step === step && a.run === run);
  }

  /** Context object sent to the model for the current step. */
  view(step) {
    const keep = this.recentLimit ?? 6;
    return {
      objective: this.task,
      classification: this.classification,
      plan: this.plan,
      currentStep: step,
      history: this.summaries,
      recentActions: this.ledger.slice(-keep).map((a) => ({ id: a.id, step: a.step, tool: a.tool, args: a.args, ok: a.ok, errorClass: a.errorClass, output: a.output })),
      activeErrors: this.errors.slice(-5),
      pendingApprovals: this.pending,
      retrievedMemories: this.retrieved,
      listing: truncate(this.listing, 1200),
      failureText: truncate(this.failureText, 2500),
    };
  }

  tokens(step) {
    return estimateTokens(this.view(step || { idx: 0, title: "", kind: "custom" }));
  }

  /** Compact when usage crosses 80% of the budget. Returns a compaction record or null. */
  async compactIfNeeded(step, summarize) {
    const before = this.tokens(step);
    if (before < this.budget * 0.8) return null;
    const keepRecent = 3;
    const old = this.ledger.slice(0, Math.max(0, this.ledger.length - keepRecent)).filter((a) => a.output !== "" && a.output !== undefined && !a.compacted);
    if (old.length === 0 && this.summaries.length < 2) return null;
    const byStep = new Map();
    for (const a of old) {
      if (!byStep.has(a.step)) byStep.set(a.step, []);
      byStep.get(a.step).push(a);
    }
    const items = [...byStep.entries()].map(([s, acts]) => ({
      step: s,
      tools: [...new Set(acts.map((a) => a.tool))],
      outcome: `${acts.filter((a) => a.ok).length} ok / ${acts.filter((a) => !a.ok).length} failed`,
      files: [...new Set(acts.flatMap((a) => [a.args?.path].filter(Boolean)))],
    }));
    const failed = old.filter((a) => !a.ok).map((a) => ({ id: a.id, tool: a.tool, errorClass: a.errorClass, error: truncate(a.output, 160) }));
    const { data } = await summarize({ items });
    this.summaries.push({
      summary: data.summary, files: [...new Set(items.flatMap((i) => i.files))], evidence: old.map((a) => a.id), failedAttempts: failed, upToStep: Math.max(...items.map((i) => i.step), 0),
    });
    for (const a of old) {
      a.output = "";
      a.compacted = true;
      a.data = undefined;
    }
    // If still over budget, shrink recent window then merge older summaries (keeping files + evidence + failures).
    this.recentLimit = this.tokens(step) > this.budget * 0.8 ? 3 : undefined;
    if (this.tokens(step) > this.budget * 0.9 && this.summaries.length > 2) {
      const merged = this.summaries.splice(0, this.summaries.length - 1);
      this.summaries.unshift({
        summary: merged.map((m) => m.summary).join("\n").slice(0, 800),
        files: [...new Set(merged.flatMap((m) => m.files))], evidence: merged.flatMap((m) => m.evidence), failedAttempts: merged.flatMap((m) => m.failedAttempts).slice(-10), upToStep: Math.max(...merged.map((m) => m.upToStep)),
      });
    }
    const after = this.tokens(step);
    const rec = { ts: new Date().toISOString(), before, after, compactedActions: old.length, preserved: { files: this.summaries.flatMap((s) => s.files).length, evidenceRefs: this.summaries.flatMap((s) => s.evidence).length, failedAttempts: failed.length } };
    this.compactions.push(rec);
    return rec;
  }
}

// ---------- relevance-scored retrieval from long-term workspace memory ----------
const tokenize = (s) => new Set(String(s || "").toLowerCase().match(/[a-z_][a-z0-9_./-]{2,}/g) || []);
const KIND_WEIGHT = { issue: 1.3, validation: 1.2, decision: 1.1, config: 1.0, repo_structure: 0.9, task_summary: 0.8 };

export function scoreMemory(mem, queryTokens, now = Date.now()) {
  const mt = new Set([...tokenize(mem.content), ...(mem.tags || [])]);
  let hit = 0;
  for (const t of queryTokens) if (mt.has(t)) hit++;
  const overlap = queryTokens.size ? hit / Math.sqrt(queryTokens.size * Math.max(mt.size, 1)) : 0;
  const ageDays = (now - new Date(mem.createdAt).getTime()) / 86400000;
  const recency = 1 / (1 + ageDays);
  return overlap * (KIND_WEIGHT[mem.kind] || 1) + 0.05 * recency;
}

export async function retrieveMemories(workspace, query, { k = 4, maxTokens = 600 } = {}) {
  const rows = await db.select().from(memories).where(eq(memories.workspace, workspace)).orderBy(desc(memories.createdAt)).limit(200);
  const q = tokenize(query);
  const scored = rows.map((m) => ({ m, score: scoreMemory(m, q) })).filter((x) => x.score > 0.06).sort((a, b) => b.score - a.score);
  const out = [];
  let used = 0;
  for (const { m, score } of scored) {
    const t = estimateTokens(m.content);
    if (out.length >= k || used + t > maxTokens) continue;
    used += t;
    out.push({ id: m.id, kind: m.kind, score: Number(score.toFixed(3)), content: m.content, sourceExecution: m.sourceExecution });
  }
  return out;
}

export async function saveMemory({ workspace, kind, content, tags = [], sourceExecution = null }) {
  const row = { id: newId("mem"), workspace, kind, content: truncate(content, 1500), tags, sourceExecution };
  await db.insert(memories).values(row);
  return row;
}

// ---------- checkpoints ----------
export async function saveCheckpoint(executionId, kind, stepIdx, state, tokenCount = 0) {
  const id = newId("ckpt");
  await db.insert(checkpoints).values({ id, executionId, kind, stepIdx, state, tokenCount });
  return id;
}

export async function latestCheckpoint(executionId) {
  // Resumable checkpoints. "rollback" and "fork" copies are written when a user restores an earlier checkpoint, so the
  // most recent resumable row is always the one to continue from.
  const rows = await db
    .select()
    .from(checkpoints)
    .where(and(eq(checkpoints.executionId, executionId), inArray(checkpoints.kind, ["step", "pause", "rollback", "fork"])))
    .orderBy(desc(checkpoints.createdAt), desc(checkpoints.id))
    .limit(1);
  return rows[0] || null;
}
