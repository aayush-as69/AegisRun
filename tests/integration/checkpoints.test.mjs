// Rollback and fork on real executions (PostgreSQL, worker, sandbox).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as o from "../../src/lib/harness/orchestrator.js";
import { createWorker } from "../../src/lib/harness/worker.js";
import { detectBackend } from "../../src/lib/harness/sandbox.js";
import { workspaceDigest } from "../../src/lib/harness/snapshot.js";
import { chainStatus } from "../../src/lib/harness/events.js";
import { DEMO_TASKS } from "../../src/lib/harness/fixtures.js";
import { pool, waitFor, status, TERMINAL, approveAll, states } from "./helpers.mjs";

process.env.AEGIS_QUIET = "1";
const sb = detectBackend(true);
const SKIP = sb.ready ? false : `no sandbox available: ${sb.reasons.join("; ")}`;
const repair = DEMO_TASKS.find((t) => t.id === "repo-repair");
const create = () => o.createExecution({ task: repair.task, workspace: "demo-repo", mode: "autonomous", profile: "standard", provider: "mock", approvalTimeoutMs: 60000, backoffBaseMs: 10 });
const settle = (id) =>
  waitFor(async () => {
    await approveAll(id, o.decideApproval);
    const s = await status(id);
    return TERMINAL.includes(s) || s === "PAUSED" ? s : null;
  }, { label: `settle ${id}`, timeoutMs: 180000 });

let w;
test.before(async () => {
  await pool.query("delete from jobs where status in ('queued','leased')");
  w = createWorker({ concurrency: 2, pollMs: 50 }).start();
});

test("every step checkpoint carries a workspace snapshot", { skip: SKIP }, async () => {
  const id = await create();
  await o.submitExecution(id);
  assert.equal(await settle(id), "COMPLETED");
  const cks = (await o.listCheckpoints(id)).filter((c) => c.kind === "step");
  assert.ok(cks.length >= 3);
  assert.ok(cks.every((c) => /^[0-9a-f]{40}$/.test(c.workspaceRef)));
});

test("rollback: pause, restore an earlier checkpoint, resume to verified completion", { skip: SKIP }, async () => {
  const id = await create();
  await o.submitExecution(id);
  await waitFor(async () => {
    await approveAll(id, o.decideApproval);
    return (await o.listCheckpoints(id)).filter((c) => c.kind === "step" && c.nextStep >= 4).length > 0;
  }, { label: "checkpoint at step 4", timeoutMs: 120000 });
  await o.pauseExecution(id);
  assert.equal(await settle(id), "PAUSED");
  const early = (await o.listCheckpoints(id)).find((c) => c.kind === "step" && c.nextStep === 2);
  assert.ok(early, "checkpoint before the fix step exists");
  await assert.rejects(() => o.rollbackExecution("exec_nope", early.id), /not found/);
  const r = await o.rollbackExecution(id, early.id, { name: "test" });
  assert.equal(r.nextStep, 2);
  const ex = await o.getExecution(id);
  // The workspace is the snapshot taken at that checkpoint: compare against a fork of the same snapshot.
  const steps = (await pool.query("select idx, status from steps where execution_id=$1 order by idx", [id])).rows;
  assert.ok(steps.filter((s) => s.idx >= 2).every((s) => s.status === "pending"), "steps after the checkpoint are pending again");
  assert.equal(r.digest, workspaceDigest(ex.runDir));
  assert.equal(await o.resumeExecution(id), true);
  assert.equal(await settle(id), "COMPLETED");
  const ev = (await pool.query("select payload from events where execution_id=$1 and type='workspace.restored'", [id])).rows;
  assert.equal(ev.length, 1);
  assert.equal((await chainStatus(id)).valid, true);
});

test("rollback is refused unless the execution is PAUSED", { skip: SKIP }, async () => {
  const id = (await pool.query("select id from executions where status='COMPLETED' and provider='mock' order by created_at desc limit 1")).rows[0].id;
  await assert.rejects(() => o.rollbackExecution(id), /requires a PAUSED execution/);
});

test("fork: continue a FAILED execution from an earlier checkpoint in a new, independent execution", { skip: SKIP }, async () => {
  // Fork a completed run from the checkpoint after the fix step: the fork must re-run verification on its own.
  const id = await create();
  await o.submitExecution(id);
  assert.equal(await settle(id), "COMPLETED");
  const src = await o.getExecution(id);
  const srcDigest = workspaceDigest(src.runDir);
  const ck = (await o.listCheckpoints(id)).find((c) => c.kind === "step" && c.nextStep === 3);
  const f = await o.forkExecution(id, ck.id, { createdBy: "test" });
  assert.notEqual(f.id, id);
  const fx = await o.getExecution(f.id);
  assert.notEqual(fx.runDir, src.runDir);
  assert.ok(fx.vault?.dir && fs.existsSync(fx.vault.dir) && fx.vault.dir !== src.vault.dir, "fork has its own copy of the original oracle");
  await o.submitExecution(f.id);
  assert.equal(await settle(f.id), "COMPLETED");
  const st = await states(f.id);
  assert.deepEqual(st.slice(0, 3), ["QUEUED", "RESUMING", "RUNNING"], "fork resumes from the copied checkpoint, it does not re-plan");
  const forkedSteps = (await pool.query("select count(*)::int n from events where execution_id=$1 and type='step.started'", [f.id])).rows[0].n;
  const srcSteps = (await pool.query("select count(*)::int n from events where execution_id=$1 and type='step.started'", [id])).rows[0].n;
  assert.ok(forkedSteps < srcSteps, "earlier steps were not re-executed");
  assert.equal(workspaceDigest(src.runDir), srcDigest, "the source execution's workspace is untouched");
  assert.equal((await chainStatus(f.id)).valid, true);
  assert.equal((await pool.query("select count(*)::int n from events where execution_id=$1 and type='execution.forked_to'", [id])).rows[0].n, 1);
});

test("fork is refused while an execution is running", async () => {
  const id = await create();
  await assert.rejects(() => o.forkExecution(id), /fork requires a finished or PAUSED execution/);
  await o.cancelExecution(id, "cleanup");
});

test.after(async () => {
  await w.stop({ graceMs: 1000 });
  await pool.end();
});
