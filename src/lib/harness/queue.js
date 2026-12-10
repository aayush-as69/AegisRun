// Durable execution queue on PostgreSQL.
//
// Guarantees (and their limits):
//  - A job is driven by at most one worker at a time: claims use FOR UPDATE SKIP LOCKED, and every write a worker makes
//    afterwards is fenced on (lease_owner = me AND status = 'leased').
//  - At most one live job per execution (partial unique index), and enqueue is idempotent on idempotency_key.
//  - A worker that dies stops heart-beating; its lease expires and another worker reclaims the job and resumes the
//    execution from the latest checkpoint. This is at-least-once delivery of the *job*. Individual side effects inside
//    the execution are NOT exactly-once: see docs/RECOVERY_MODEL.md for how non-idempotent steps are handled.
//  - Jobs that exceed max_attempts move to 'dead' (dead-letter) and their execution is failed with the reason.
import { pool } from "../../db/index.js";
import { newId } from "./util.js";

export const DEFAULT_LEASE_MS = Number(process.env.AEGIS_LEASE_MS || 30_000);

const row = (r) =>
  r && {
    id: r.id, executionId: r.execution_id, kind: r.kind, status: r.status, idempotencyKey: r.idempotency_key, attempts: r.attempts, maxAttempts: r.max_attempts,
    leaseOwner: r.lease_owner, leaseExpiresAt: r.lease_expires_at, heartbeatAt: r.heartbeat_at, runAfter: r.run_after, lastError: r.last_error, createdAt: r.created_at, finishedAt: r.finished_at,
  };

/**
 * Enqueue a job. Idempotent: the same idempotencyKey returns the existing job with duplicate=true.
 * If the execution already has a live job, that job is returned (duplicate=true) instead of creating a second one.
 */
export async function enqueue({ executionId, kind = "run", idempotencyKey, maxAttempts = 3, delayMs = 0 }) {
  if (!executionId) throw new Error("executionId is required");
  const key = idempotencyKey || `${kind}:${executionId}`;
  const id = newId("job");
  const ins = await pool.query(
    `INSERT INTO jobs (id, execution_id, kind, idempotency_key, max_attempts, run_after)
     VALUES ($1, $2, $3, $4, $5, now() + ($6 || ' milliseconds')::interval)
     ON CONFLICT DO NOTHING RETURNING *`,
    [id, executionId, kind, key, maxAttempts, String(Math.max(0, delayMs | 0))],
  );
  if (ins.rows[0]) return { job: row(ins.rows[0]), duplicate: false };
  const existing = await pool.query(
    `SELECT * FROM jobs WHERE idempotency_key = $1 OR (execution_id = $2 AND status IN ('queued','leased')) ORDER BY (idempotency_key = $1) DESC, created_at DESC LIMIT 1`,
    [key, executionId],
  );
  return { job: row(existing.rows[0]) || null, duplicate: true };
}

/**
 * Move jobs whose lease expired and that have no attempts left to the dead-letter state.
 * Returns the dead jobs so the caller can fail their executions.
 */
export async function deadLetterExpired() {
  const r = await pool.query(
    `UPDATE jobs SET status = 'dead', finished_at = now(), last_error = coalesce(last_error, '') || ' | lease expired after final attempt (worker lost)', lease_owner = NULL
     WHERE status = 'leased' AND lease_expires_at < now() AND attempts >= max_attempts RETURNING *`,
  );
  return r.rows.map(row);
}

/** Claim one runnable job (queued, or leased with an expired lease) for workerId. */
export async function claim(workerId, leaseMs = DEFAULT_LEASE_MS) {
  const r = await pool.query(
    `UPDATE jobs SET status = 'leased', lease_owner = $1, lease_expires_at = now() + ($2 || ' milliseconds')::interval, heartbeat_at = now(), attempts = attempts + 1
     WHERE id = (
       SELECT id FROM jobs
       WHERE (status = 'queued' AND run_after <= now()) OR (status = 'leased' AND lease_expires_at < now() AND attempts < max_attempts)
       ORDER BY run_after, created_at
       FOR UPDATE SKIP LOCKED LIMIT 1
     ) RETURNING *`,
    [workerId, String(leaseMs)],
  );
  return row(r.rows[0]) || null;
}

/** Extend the lease. Returns false if this worker no longer owns the job (it must stop immediately). */
export async function heartbeat(jobId, workerId, leaseMs = DEFAULT_LEASE_MS) {
  const r = await pool.query(
    `UPDATE jobs SET lease_expires_at = now() + ($3 || ' milliseconds')::interval, heartbeat_at = now()
     WHERE id = $1 AND lease_owner = $2 AND status = 'leased' RETURNING id`,
    [jobId, workerId, String(leaseMs)],
  );
  return r.rowCount === 1;
}

/** True while workerId holds a live lease on a job for this execution (fencing check). */
export async function ownsExecution(executionId, workerId) {
  const r = await pool.query(`SELECT 1 FROM jobs WHERE execution_id = $1 AND lease_owner = $2 AND status = 'leased' AND lease_expires_at > now() LIMIT 1`, [executionId, workerId]);
  return r.rowCount === 1;
}

/** Finish a job. Fenced: has no effect unless workerId still owns it. */
export async function complete(jobId, workerId, { status = "done", error = null } = {}) {
  const r = await pool.query(
    `UPDATE jobs SET status = $3, last_error = $4, finished_at = now(), lease_owner = NULL, lease_expires_at = NULL
     WHERE id = $1 AND lease_owner = $2 AND status = 'leased' RETURNING id`,
    [jobId, workerId, status, error],
  );
  return r.rowCount === 1;
}

/** Give a job back to the queue (graceful shutdown): another worker resumes it from its checkpoint. */
export async function release(jobId, workerId, reason = "released by worker") {
  const r = await pool.query(
    `UPDATE jobs SET status = 'queued', lease_owner = NULL, lease_expires_at = NULL, attempts = greatest(attempts - 1, 0), last_error = $3
     WHERE id = $1 AND lease_owner = $2 AND status = 'leased' RETURNING id`,
    [jobId, workerId, reason],
  );
  return r.rowCount === 1;
}

export async function cancelJobs(executionId, reason = "execution cancelled") {
  await pool.query(`UPDATE jobs SET status = 'cancelled', finished_at = now(), last_error = $2 WHERE execution_id = $1 AND status = 'queued'`, [executionId, reason]);
}

export async function liveJob(executionId) {
  const r = await pool.query(`SELECT * FROM jobs WHERE execution_id = $1 AND status IN ('queued','leased') ORDER BY created_at DESC LIMIT 1`, [executionId]);
  return row(r.rows[0]) || null;
}

export async function jobsFor(executionId) {
  const r = await pool.query(`SELECT * FROM jobs WHERE execution_id = $1 ORDER BY created_at`, [executionId]);
  return r.rows.map(row);
}

export async function queueStats() {
  const r = await pool.query(`SELECT status, count(*)::int AS n FROM jobs GROUP BY status`);
  const out = { queued: 0, leased: 0, done: 0, dead: 0, cancelled: 0 };
  for (const x of r.rows) out[x.status] = x.n;
  const stale = await pool.query(`SELECT count(*)::int AS n FROM jobs WHERE status = 'leased' AND lease_expires_at < now()`);
  out.staleLeases = stale.rows[0].n;
  return out;
}

/** Executions in an active state with no live job (e.g. enqueue lost in a crash). Older than graceMs only. */
export async function orphanedExecutions(activeStates, graceMs = 30_000) {
  const r = await pool.query(
    `SELECT e.id FROM executions e
     WHERE e.status = ANY($1) AND e.created_at < now() - ($2 || ' milliseconds')::interval
       AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.execution_id = e.id AND j.status IN ('queued','leased'))`,
    [activeStates, String(graceMs)],
  );
  return r.rows.map((x) => x.id);
}
