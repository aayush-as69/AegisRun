// End-to-end harness behaviour on the real engine: PostgreSQL, the durable queue, worker processes and the sandbox.
// Uses the explicitly selected mock provider (deterministic, labelled simulated). Requires a ready sandbox; skipped
// (with the reason printed) when none is available.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import * as o from "../../src/lib/harness/orchestrator.js";
import { createWorker } from "../../src/lib/harness/worker.js";
import { detectBackend } from "../../src/lib/harness/sandbox.js";
import { chainStatus } from "../../src/lib/harness/events.js";
import { DEMO_TASKS } from "../../src/lib/harness/fixtures.js";
import { pool, waitFor, status, TERMINAL, approveAll, states, sleep } from "./helpers.mjs";

process.env.AEGIS_QUIET = "1";
const repair = DEMO_TASKS.find((t) => t.id === "repo-repair");
const sb = detectBackend(true);
const SKIP = sb.ready ? false : `no sandbox available: ${sb.reasons.join("; ")}`;
const create = (extra = {}) => o.createExecution({ task: repair.task, workspace: "demo-repo", mode: "autonomous", profile: "standard", provider: "mock", approvalTimeoutMs: 60000, backoffBaseMs: 10, ...extra });

async function runToEnd(id, worker) {
  return waitFor(
    async () => {
      await approveAll(id, o.decideApproval);
      const s = await status(id);
      return TERMINAL.includes(s) || s === "PAUSED" ? s : null;
    },
    { label: `execution ${id} to finish`, timeoutMs: 180000 },
  );
}

test.before(async () => {
  await pool.query("delete from jobs");
});

test("repository repair completes only through verification, with a valid audit chain", { skip: SKIP }, async () => {
  const w = createWorker({ concurrency: 1, pollMs: 50 }).start();
  try {
    const id = await create();
    await o.submitExecution(id);
    assert.equal(await runToEnd(id, w), "COMPLETED");
    const st = await states(id);
    assert.deepEqual(st.slice(0, 4), ["QUEUED", "PLANNING", "VALIDATING_PLAN", "RUNNING"]);
    assert.equal(st.at(-2), "VERIFYING");
    assert.equal(st.at(-1), "COMPLETED");
    const gate = (await pool.query("select payload from events where execution_id=$1 and type='acceptance.evaluated'", [id])).rows[0].payload;
    assert.equal(gate.passed, true);
    assert.ok(gate.round.some((r) => r.type === "protected_integrity" && r.passed));
    assert.ok(gate.round.some((r) => r.type === "pytest" && r.passed));
    assert.equal((await chainStatus(id)).valid, true);
    const reasons = (await pool.query("select count(*)::int n from state_transitions where execution_id=$1 and reason = ''", [id])).rows[0].n;
    assert.equal(reasons, 0, "every transition records a reason");
  } finally {
    await w.stop({ graceMs: 1000 });
  }
});

test("a task that cannot be completed safely ends FAILED, never COMPLETED", { skip: SKIP }, async () => {
  // observe mode = read-only: every fix is denied, so verification can never pass.
  const id = await o.createExecution({ task: repair.task, workspace: "demo-repo", mode: "observe", profile: "strict", provider: "mock", backoffBaseMs: 10 });
  const r = await o.driveExecution(id);
  assert.equal(r.outcome, "FAILED");
  const ex = await o.getExecution(id);
  assert.notEqual(ex.status, "COMPLETED");
  const denied = (await pool.query("select count(*)::int n from tool_calls where execution_id=$1 and status='blocked' and error_class='permission_denied'", [id])).rows[0].n;
  assert.ok(denied > 0, "writes were denied");
  const ok = (await pool.query("select count(*)::int n from tool_calls where execution_id=$1 and status='ok' and tool in ('write_file','edit_file','delete_file')", [id])).rows[0].n;
  assert.equal(ok, 0, "no modification ran");
});

test("fail closed: without a secure sandbox the execution is blocked before any tool runs", async () => {
  const saved = { img: process.env.AEGIS_SANDBOX_IMAGE, mode: process.env.AEGIS_SANDBOX };
  process.env.AEGIS_SANDBOX_IMAGE = "aegisrun-sandbox:missing-for-test";
  process.env.AEGIS_SANDBOX = "auto";
  try {
    const id = await create();
    const r = await o.driveExecution(id);
    assert.equal(r.outcome, "FAILED");
    const ex = await o.getExecution(id);
    assert.match(ex.error, /secure sandbox unavailable/);
    const ev = (await pool.query("select payload from events where execution_id=$1 and type='sandbox.unavailable'", [id])).rows;
    assert.equal(ev.length, 1);
    assert.ok(ev[0].payload.instructions.length > 0);
    const calls = (await pool.query("select count(*)::int n from tool_calls where execution_id=$1", [id])).rows[0].n;
    assert.equal(calls, 0);
  } finally {
    if (saved.img === undefined) delete process.env.AEGIS_SANDBOX_IMAGE;
    else process.env.AEGIS_SANDBOX_IMAGE = saved.img;
    if (saved.mode === undefined) delete process.env.AEGIS_SANDBOX;
    else process.env.AEGIS_SANDBOX = saved.mode;
    detectBackend(true);
  }
});

test("token budget is enforced with BUDGET_EXCEEDED", { skip: SKIP }, async () => {
  const id = await create({ maxTotalTokens: 1000 });
  const r = await o.driveExecution(id);
  assert.equal(r.outcome, "BUDGET_EXCEEDED");
  assert.equal((await pool.query("select count(*)::int n from events where execution_id=$1 and type='budget.exceeded'", [id])).rows[0].n, 1);
});

test("pause checkpoints at a step boundary; resume continues to verified completion", { skip: SKIP }, async () => {
  const w = createWorker({ concurrency: 1, pollMs: 50 }).start();
  try {
    const id = await create();
    await o.submitExecution(id);
    await waitFor(async () => (await pool.query("select 1 from checkpoints where execution_id=$1", [id])).rowCount > 0, { label: "first checkpoint" });
    assert.equal(await o.pauseExecution(id), true);
    assert.equal(await runToEnd(id, w), "PAUSED");
    await sleep(300);
    assert.equal(await status(id), "PAUSED", "a paused execution stays paused");
    assert.equal(await o.resumeExecution(id), true);
    assert.equal(await runToEnd(id, w), "COMPLETED");
    const st = await states(id);
    const p = st.indexOf("PAUSED");
    assert.ok(p > 0 && st[p - 1] === "CHECKPOINTING" && st[p + 1] === "RESUMING");
  } finally {
    await w.stop({ graceMs: 1000 });
  }
});

test("crash recovery: a SIGKILLed worker process is replaced and the execution resumes from its checkpoint", { skip: SKIP }, async () => {
  const id = await create();
  await o.submitExecution(id);
  const env = { ...process.env, AEGIS_LEASE_MS: "2000", AEGIS_WORKER_POLL_MS: "50", AEGIS_QUIET: "1" };
  const child = spawn(process.execPath, [path.resolve("src/worker/index.js")], { env, stdio: "ignore" });
  const approver = setInterval(() => approveAll(id, o.decideApproval).catch(() => {}), 200);
  try {
    await waitFor(async () => (await pool.query("select count(*)::int n from checkpoints where execution_id=$1 and kind='step'", [id])).rows[0].n >= 2, { label: "two checkpoints", timeoutMs: 120000 });
    child.kill("SIGKILL");
    await new Promise((r) => child.once("exit", r));
    const before = await status(id);
    assert.ok(!TERMINAL.includes(before), `execution should be mid-flight when the worker dies (was ${before})`);
    const w = createWorker({ concurrency: 1, pollMs: 50, leaseMs: 2000 }).start();
    try {
      assert.equal(await runToEnd(id, w), "COMPLETED");
    } finally {
      await w.stop({ graceMs: 1000 });
    }
    const jobs = (await pool.query("select attempts, status from jobs where execution_id=$1", [id])).rows;
    assert.equal(jobs.length, 1, "the same job was reclaimed, not duplicated");
    assert.equal(jobs[0].attempts, 2);
    const resumed = (await pool.query("select payload from events where execution_id=$1 and type='execution.resumed'", [id])).rows;
    assert.ok(resumed.length >= 1 && resumed[0].payload.checkpoint, "resumed from a checkpoint");
    assert.ok((await states(id)).includes("RESUMING"));
    assert.equal((await chainStatus(id)).valid, true, "audit chain intact across the crash");
  } finally {
    clearInterval(approver);
    if (child.exitCode === null) child.kill("SIGKILL");
  }
});

test("duplicate submissions do not run an execution twice", { skip: SKIP }, async () => {
  const id = await create();
  const a = await o.submitExecution(id, { idempotencyKey: `dup:${id}` });
  const b = await o.submitExecution(id, { idempotencyKey: `dup:${id}` });
  const c = await o.submitExecution(id, { idempotencyKey: `dup2:${id}` });
  assert.equal(b.duplicate, true);
  assert.equal(c.duplicate, true);
  assert.equal(b.job.id, a.job.id);
  await o.cancelExecution(id, "test cleanup");
  assert.equal(await status(id), "CANCELLED");
});

test("an execution must name its provider; there is no silent mock default", async () => {
  await assert.rejects(() => o.createExecution({ task: repair.task, workspace: "demo-repo" }), /provider is required/);
});

test.after(() => pool.end());
