import { pool } from "../../src/db/index.js";
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function waitFor(fn, { timeoutMs = 120000, every = 200, label = "condition" } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await sleep(every);
  }
}
export const status = async (id) => (await pool.query("select status from executions where id=$1", [id])).rows[0]?.status;
export const TERMINAL = ["COMPLETED", "FAILED", "CANCELLED", "BUDGET_EXCEEDED"];
export async function approveAll(id, decideApproval) {
  const r = await pool.query("select id from approvals where execution_id=$1 and status='pending'", [id]);
  for (const a of r.rows) await decideApproval(a.id, "approve", "integration test").catch(() => {});
}
export async function states(id) {
  return (await pool.query("select to_state from state_transitions where execution_id=$1 order by id", [id])).rows.map((r) => r.to_state);
}
/**
 * Start from an idle queue: delete jobs AND end executions left active by earlier, interrupted runs. Deleting jobs alone
 * is not enough, because orphan recovery re-enqueues any execution still in an active state, and a single-slot test
 * worker would then spend its time on someone else's leftover run.
 */
export async function idleQueue() {
  await pool.query("delete from jobs");
  await pool.query(`update executions set status = 'CANCELLED', error = coalesce(error, 'reset by test setup'), finished_at = coalesce(finished_at, now()) where status not in ('COMPLETED','FAILED','CANCELLED','BUDGET_EXCEEDED')`);
  await pool.query(`update approvals set status = 'cancelled', decided_by = 'system', decision_note = 'reset by test setup', decided_at = now() where status = 'pending'`);
}
export { pool };
