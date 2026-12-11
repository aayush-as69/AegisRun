// Security Center: the security posture and every security-relevant record across executions, computed from what the
// engine already persists (tool calls, approvals, verifications, the hash-chained event log, tokens). Nothing here is
// sampled or estimated; an empty section means nothing of that kind was recorded in the window.
// Database-backed modules are imported inside securityOverview so the pure helpers below load without a database.
import { sandboxStatus } from "./sandbox.js";
import { listToolManifests } from "./tool-registry.js";

// Event types that are security incidents in their own right, with the severity shown when the payload has none.
export const INCIDENT_EVENTS = {
  "security.bypass_blocked": "high",
  "security.injection_detected": "medium",
  "sandbox.unavailable": "high",
  "tool.reconciliation_required": "medium",
  "budget.exceeded": "low",
};
const SEVERITY_RANK = { critical: 0, high: 1, medium: 2, low: 3 };

/** Severity of a blocked tool call: denials of HIGH/CRITICAL actions matter more than malformed arguments. */
export function blockedSeverity(row) {
  if (row.decision === "invalid") return "low";
  if (row.risk === "CRITICAL") return "critical";
  if (row.risk === "HIGH") return "high";
  return "medium";
}

export function clampDays(d) {
  const n = Number(d);
  return Number.isFinite(n) ? Math.min(Math.max(Math.round(n), 1), 90) : 30;
}

export async function securityOverview({ days = 30, principal = null, auditSample = 20 } = {}) {
  const { pool } = await import("../../db/index.js");
  const { chainStatus } = await import("./events.js");
  const { authConfig, separationOfDuties } = await import("./auth.js");
  const window = clampDays(days);
  const since = new Date(Date.now() - window * 86400_000);
  const q = (sql, params = []) => pool.query(sql, [since, ...params]).then((r) => r.rows);

  const [blockedByReason, blockedRecent, approvalStats, approvalRecent, tamper, incidentRows, execCounts] = await Promise.all([
    q(`SELECT decision, error_class, risk, COUNT(*)::int AS n FROM tool_calls WHERE status = 'blocked' AND created_at >= $1 GROUP BY 1, 2, 3 ORDER BY n DESC`),
    q(`SELECT id, execution_id, tool, args, risk, decision, error_class, result->>'output' AS reason, created_at FROM tool_calls WHERE status = 'blocked' AND created_at >= $1 ORDER BY created_at DESC LIMIT 40`),
    q(`SELECT status, COUNT(*)::int AS n FROM approvals WHERE created_at >= $1 GROUP BY 1`),
    q(`SELECT id, execution_id, tool, risk, status, decided_by, decision_note, command, created_at, decided_at FROM approvals WHERE created_at >= $1 AND status <> 'pending' ORDER BY COALESCE(decided_at, created_at) DESC LIMIT 25`),
    // Integrity validators compare protected files against the sealed vault; a failure means the agent changed one.
    q(`SELECT v.id, v.execution_id, v.validator, v.output, v.created_at FROM verifications v WHERE v.type = 'protected_integrity' AND v.passed = false AND v.created_at >= $1 ORDER BY v.created_at DESC LIMIT 25`),
    q(`SELECT execution_id, seq, type, payload, ts FROM events WHERE type = ANY($2) AND ts >= $1 ORDER BY ts DESC LIMIT 100`, [Object.keys(INCIDENT_EVENTS)]),
    q(`SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE kind = 'task')::int AS tasks FROM executions WHERE created_at >= $1`),
  ]);

  const incidents = [
    ...incidentRows.map((e) => ({
      kind: e.type, severity: e.payload?.severity || INCIDENT_EVENTS[e.type], executionId: e.execution_id, ts: e.ts.toISOString(), evidence: `event #${e.seq}`,
      summary: incidentSummary(e),
    })),
    ...blockedRecent.filter((b) => blockedSeverity(b) !== "low").map((b) => ({
      kind: "tool.blocked", severity: blockedSeverity(b), executionId: b.execution_id, ts: b.created_at.toISOString(), evidence: b.id,
      summary: `${b.tool} ${b.risk} — ${b.decision}: ${String(b.reason || b.error_class || "").slice(0, 200)}`,
    })),
    ...tamper.map((t) => ({ kind: "integrity.failed", severity: "high", executionId: t.execution_id, ts: t.created_at.toISOString(), evidence: t.id, summary: String(t.output || t.validator).split("\n")[0].slice(0, 200) })),
  ].sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || b.ts.localeCompare(a.ts)).slice(0, 60);

  // Audit chains of the most recent executions, re-verified now.
  const recent = (await pool.query("SELECT id FROM executions ORDER BY created_at DESC LIMIT $1", [Math.min(Math.max(auditSample, 1), 100)])).rows;
  const chains = await Promise.all(recent.map(async (r) => ({ id: r.id, ...(await chainStatus(r.id)) })));
  const broken = chains.filter((c) => !c.valid);

  let tokens = null;
  if (principal?.role === "admin") {
    const rows = (await pool.query(`SELECT role, revoked_at, expires_at, last_used_at, workspaces FROM api_tokens`)).rows;
    const now = Date.now();
    const active = rows.filter((t) => !t.revoked_at && (!t.expires_at || t.expires_at.getTime() > now));
    tokens = {
      active: active.length,
      revoked: rows.filter((t) => t.revoked_at).length,
      expired: rows.filter((t) => !t.revoked_at && t.expires_at && t.expires_at.getTime() <= now).length,
      activeByRole: Object.fromEntries(["viewer", "operator", "approver", "admin"].map((r) => [r, active.filter((t) => t.role === r).length])),
      activeAdmins: active.filter((t) => t.role === "admin").length,
      neverExpire: active.filter((t) => !t.expires_at).length,
      unusedFor30Days: active.filter((t) => !t.last_used_at || now - t.last_used_at.getTime() > 30 * 86400_000).length,
      globalScope: active.filter((t) => (t.workspaces || []).includes("*")).length,
    };
  }

  const tools = listToolManifests();
  const sb = sandboxStatus();
  const auth = authConfig();
  const findings = postureFindings({ sb, auth, tokens, broken: broken.length, production: process.env.NODE_ENV === "production" });
  const counts = Object.fromEntries(approvalStats.map((a) => [a.status, a.n]));

  return {
    windowDays: window,
    since: since.toISOString(),
    posture: {
      sandbox: { backend: sb.backend || null, ready: Boolean(sb.ready), isolated: Boolean(sb.isolatedExecution), runtime: sb.runtime || null, rootless: Boolean(sb.rootless), note: sb.note },
      auth: { mode: auth.mode, warning: auth.warning, separationOfDuties: separationOfDuties() },
      tools: { total: tools.length, external: tools.filter((t) => t.sideEffect === "external").length, highRisk: tools.filter((t) => ["HIGH", "CRITICAL"].includes(t.risk)).length, bySource: countBy(tools, (t) => t.source) },
      findings,
    },
    totals: {
      executions: execCounts[0]?.total ?? 0,
      blocked: blockedByReason.reduce((a, r) => a + r.n, 0),
      bypassBlocked: incidentRows.filter((e) => e.type === "security.bypass_blocked").length,
      injections: incidentRows.filter((e) => e.type === "security.injection_detected").length,
      integrityFailures: tamper.length,
      approvals: counts,
      auditChecked: chains.length,
      auditBroken: broken.length,
    },
    blockedByReason,
    incidents,
    approvals: approvalRecent.map((a) => ({ ...a, created_at: a.created_at.toISOString(), decided_at: a.decided_at?.toISOString() || null })),
    audit: { checked: chains.length, broken: broken.map((b) => ({ id: b.id, brokenAt: b.brokenAt ?? null, reason: b.reason || null })) },
    tokens,
  };
}

function countBy(xs, f) {
  const m = {};
  for (const x of xs) m[f(x) || "unknown"] = (m[f(x) || "unknown"] || 0) + 1;
  return m;
}

/** Configuration weaknesses worth acting on, most serious first. Pure so it can be tested without a database. */
export function postureFindings({ sb, auth, tokens, broken = 0, production = false }) {
  const f = [];
  if (!sb.ready) f.push({ severity: "critical", title: "No sandbox available", detail: "Executions are blocked until a sandbox backend is ready (fail-closed)." });
  else if (!sb.isolatedExecution) f.push({ severity: "critical", title: "Unsafe development sandbox in use", detail: "Commands run as host processes. Never use this for untrusted repositories." });
  else if (sb.runtime !== "runsc") f.push({ severity: "low", title: "Containers use runc, not gVisor", detail: "Set AEGIS_SANDBOX_RUNTIME=runsc where gVisor is installed for a stronger kernel boundary." });
  if (auth.mode === "disabled") f.push({ severity: production ? "critical" : "high", title: "Authentication disabled", detail: auth.warning || "Every request acts as an admin." });
  if (broken) f.push({ severity: "critical", title: `${broken} audit chain(s) failed verification`, detail: "A recorded event was altered or removed after it was written." });
  if (tokens) {
    if (tokens.activeAdmins > 3) f.push({ severity: "medium", title: `${tokens.activeAdmins} active admin tokens`, detail: "Prefer operator/approver tokens and keep admin tokens few." });
    if (tokens.neverExpire) f.push({ severity: "low", title: `${tokens.neverExpire} token(s) never expire`, detail: "Create tokens with --days so a leaked token stops working on its own." });
    if (tokens.unusedFor30Days) f.push({ severity: "low", title: `${tokens.unusedFor30Days} active token(s) unused for 30+ days`, detail: "Revoke tokens nobody uses." });
  }
  return f.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);
}

/** One readable line for an incident event, from whichever fields that event type records. */
export function incidentSummary(e) {
  const p = e.payload || {};
  switch (e.type) {
    case "security.injection_detected":
      return `${p.tool}${p.source ? ` (${p.source})` : ""}: ${(p.patterns || []).join(", ")} — ${p.handling || "neutralised"}`;
    case "sandbox.unavailable":
      return `Execution blocked, no sandbox: ${(p.reasons || []).join("; ") || p.note || "unavailable"}`;
    case "budget.exceeded":
      return `Token budget exhausted: ${p.tokens} of ${p.limit}`;
    case "tool.reconciliation_required":
      return `${p.tool}: a non-idempotent external action may already have happened; a person must confirm before it is retried`;
    default:
      return String(p.reason || p.error || p.message || e.type).slice(0, 240);
  }
}
