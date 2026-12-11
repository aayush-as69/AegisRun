// Command Center: what is running right now, what needs a human, and whether the workers are healthy. Read straight
// from executions, steps, jobs and approvals; nothing is cached or estimated.
// Database-backed modules are imported inside commandCenter so attentionItems loads without a database.
import { TERMINAL } from "./state-machine.js";

const SLOW_APPROVAL_MS = 10 * 60_000;

export async function commandCenter({ principal = null, now = Date.now() } = {}) {
  const { pool } = await import("../../db/index.js");
  const { queueStats, DEFAULT_LEASE_MS } = await import("./queue.js");
  const scope = principal && !principal.workspaces?.includes("*") ? principal.workspaces : null;
  const terminal = [...TERMINAL];
  const scoped = (alias = "e") => (scope ? ` AND ${alias}.workspace = ANY($2)` : "");
  const params = (first) => (scope ? [first, scope] : [first]);

  const active = (
    await pool.query(
      `SELECT e.id, e.task, e.status, e.workspace, e.provider, e.model, e.mode, e.retry_count, e.tokens_in, e.tokens_out, e.current_step, e.created_at, e.started_at, e.kind,
              (SELECT count(*)::int FROM steps s WHERE s.execution_id = e.id) AS steps_total,
              (SELECT s.title FROM steps s WHERE s.execution_id = e.id AND s.idx = e.current_step LIMIT 1) AS step_title,
              (SELECT count(*)::int FROM approvals a WHERE a.execution_id = e.id AND a.status = 'pending') AS pending_approvals,
              j.lease_owner, j.heartbeat_at, j.lease_expires_at, j.status AS job_status, j.attempts AS job_attempts
         FROM executions e
         LEFT JOIN LATERAL (SELECT * FROM jobs j WHERE j.execution_id = e.id AND j.status IN ('queued','leased') ORDER BY j.created_at DESC LIMIT 1) j ON true
        WHERE NOT (e.status = ANY($1)) AND e.kind = 'task'${scoped()}
        ORDER BY e.created_at DESC LIMIT 50`,
      params(terminal),
    )
  ).rows.map((r) => {
    const leaseExpired = r.job_status === "leased" && r.lease_expires_at && r.lease_expires_at.getTime() < now;
    return {
      id: r.id, task: r.task, status: r.status, workspace: r.workspace, provider: r.provider, model: r.model, mode: r.mode, retries: r.retry_count,
      tokens: r.tokens_in + r.tokens_out, step: { current: r.current_step, total: r.steps_total, title: r.step_title },
      pendingApprovals: r.pending_approvals, startedAt: (r.started_at || r.created_at).toISOString(), elapsedMs: now - (r.started_at || r.created_at).getTime(),
      worker: r.lease_owner ? { id: r.lease_owner, heartbeatAgoMs: r.heartbeat_at ? now - r.heartbeat_at.getTime() : null, leaseExpired } : null,
      job: r.job_status ? { status: r.job_status, attempts: r.job_attempts } : null,
      // Active, not paused or waiting on a person, and no live job: nothing will advance it until recovery re-enqueues it.
      orphaned: !r.job_status && !["PAUSED", "WAITING_APPROVAL", "CREATED"].includes(r.status),
    };
  });

  const approvals = (
    await pool.query(
      `SELECT a.id, a.execution_id, a.tool, a.risk, a.command, a.reason, a.created_at, e.task, e.workspace
         FROM approvals a JOIN executions e ON e.id = a.execution_id
        WHERE a.status = $1${scoped()} ORDER BY a.created_at ASC LIMIT 20`,
      params("pending"),
    )
  ).rows.map((a) => ({ id: a.id, executionId: a.execution_id, tool: a.tool, risk: a.risk, command: a.command, reason: a.reason, task: a.task, waitingMs: now - a.created_at.getTime() }));

  // Workers: anyone holding or recently holding a lease. A worker is alive if it heartbeated within two lease periods.
  const workers = (
    await pool.query(
      `SELECT lease_owner AS id, max(heartbeat_at) AS last_heartbeat, count(*) FILTER (WHERE status = 'leased')::int AS leased,
              count(*) FILTER (WHERE status = 'done' AND finished_at > now() - interval '1 hour')::int AS done_last_hour
         FROM jobs WHERE lease_owner IS NOT NULL AND (status = 'leased' OR heartbeat_at > now() - interval '1 hour')
        GROUP BY lease_owner ORDER BY max(heartbeat_at) DESC NULLS LAST LIMIT 20`,
    )
  ).rows.map((w) => ({ id: w.id, lastHeartbeatAgoMs: w.last_heartbeat ? now - w.last_heartbeat.getTime() : null, alive: Boolean(w.last_heartbeat) && now - w.last_heartbeat.getTime() < 2 * DEFAULT_LEASE_MS, leased: w.leased, doneLastHour: w.done_last_hour }));

  const last24 = (
    await pool.query(
      `SELECT status, count(*)::int AS n FROM executions e WHERE e.kind = 'task' AND e.finished_at > now() - interval '24 hours'${scope ? " AND e.workspace = ANY($1)" : ""} GROUP BY status`,
      scope ? [scope] : [],
    )
  ).rows;
  const recentFailures = (
    await pool.query(
      `SELECT e.id, e.task, e.status, e.error, e.finished_at FROM executions e
        WHERE e.kind = 'task' AND e.status IN ('FAILED','BUDGET_EXCEEDED') AND e.finished_at > now() - interval '24 hours'${scope ? " AND e.workspace = ANY($1)" : ""}
        ORDER BY e.finished_at DESC LIMIT 8`,
      scope ? [scope] : [],
    )
  ).rows.map((r) => ({ id: r.id, task: r.task, status: r.status, error: r.error, finishedAt: r.finished_at.toISOString() }));
  const deadJobs = (await pool.query(`SELECT j.id, j.execution_id, j.last_error, j.finished_at FROM jobs j WHERE j.status = 'dead' AND j.finished_at > now() - interval '24 hours' ORDER BY j.finished_at DESC LIMIT 10`)).rows;

  const queue = await queueStats();
  const attention = attentionItems({ active, approvals, workers, queue, deadJobs });
  return {
    generatedAt: new Date(now).toISOString(),
    active,
    approvals,
    workers,
    queue,
    last24h: Object.fromEntries(last24.map((r) => [r.status, r.n])),
    recentFailures,
    attention,
  };
}

/** Things a person should look at, most urgent first. Pure so it is testable without a database. */
export function attentionItems({ active = [], approvals = [], workers = [], queue = {}, deadJobs = [] }) {
  const out = [];
  for (const a of active) {
    if (a.worker?.leaseExpired) out.push({ level: "high", kind: "stalled", executionId: a.id, text: `Worker ${a.worker.id} stopped heartbeating; the lease expired and another worker should reclaim the job.` });
    if (a.orphaned) out.push({ level: "high", kind: "orphaned", executionId: a.id, text: `In ${a.status} with no queued or leased job; recovery will re-enqueue it on the next worker start.` });
  }
  for (const p of approvals) {
    if (p.waitingMs > SLOW_APPROVAL_MS) out.push({ level: p.risk === "CRITICAL" || p.risk === "HIGH" ? "high" : "medium", kind: "approval", executionId: p.executionId, approvalId: p.id, text: `${p.risk} ${p.tool} has waited ${Math.round(p.waitingMs / 60_000)} min for approval.` });
  }
  if ((queue.queued || 0) > 0 && !workers.some((w) => w.alive)) out.push({ level: "high", kind: "no_workers", text: `${queue.queued} job(s) queued and no worker has heartbeated recently. Start one with \`aegisrun worker\`.` });
  for (const d of deadJobs) out.push({ level: "medium", kind: "dead_letter", executionId: d.execution_id, text: `Job dead-lettered after its last attempt: ${String(d.last_error || "no error recorded").slice(0, 160)}` });
  for (const a of active) if (a.status === "PAUSED") out.push({ level: "low", kind: "paused", executionId: a.id, text: "Paused; resume or roll back from the execution page." });
  const rank = { high: 0, medium: 1, low: 2 };
  return out.sort((a, b) => rank[a.level] - rank[b.level]);
}
