// Durable queue semantics against a real PostgreSQL database.
import test from "node:test";
import assert from "node:assert/strict";
import * as q from "../../src/lib/harness/queue.js";
import { pool, sleep } from "./helpers.mjs";

process.env.AEGIS_QUIET = "1";
test.before(async () => {
  await pool.query("delete from jobs");
});
const exec = (n) => `exec_q${Date.now().toString(36)}${n}`;

test("enqueue is idempotent per key and allows one live job per execution", async () => {
  const id = exec("a");
  const a = await q.enqueue({ executionId: id, idempotencyKey: `k:${id}` });
  const b = await q.enqueue({ executionId: id, idempotencyKey: `k:${id}` });
  const c = await q.enqueue({ executionId: id, idempotencyKey: `other:${id}` });
  assert.equal(a.duplicate, false);
  assert.equal(b.duplicate, true);
  assert.equal(b.job.id, a.job.id);
  assert.equal(c.duplicate, true, "a second live job for the same execution is refused");
  assert.equal(c.job.id, a.job.id);
  assert.equal((await q.jobsFor(id)).length, 1);
});

test("concurrent claims never hand the same job to two workers", async () => {
  const ids = [exec("b1"), exec("b2"), exec("b3")];
  for (const id of ids) await q.enqueue({ executionId: id });
  const claims = await Promise.all(Array.from({ length: 8 }, (_, i) => q.claim(`w${i}`, 30000)));
  const got = claims.filter(Boolean).filter((j) => ids.includes(j.executionId));
  assert.equal(new Set(got.map((j) => j.id)).size, got.length, "duplicate claim");
  assert.ok(got.length >= 3);
  for (const j of got) await q.complete(j.id, j.leaseOwner);
});

test("heartbeat and completion are fenced to the lease owner", async () => {
  const id = exec("c");
  await q.enqueue({ executionId: id });
  const j = await waitClaim(id, "owner");
  assert.equal(await q.heartbeat(j.id, "intruder"), false);
  assert.equal(await q.complete(j.id, "intruder"), false);
  assert.equal(await q.ownsExecution(id, "owner"), true);
  assert.equal(await q.heartbeat(j.id, "owner"), true);
  assert.equal(await q.complete(j.id, "owner"), true);
  assert.equal(await q.ownsExecution(id, "owner"), false);
});

test("an expired lease is reclaimed by another worker and the old owner is fenced out", async () => {
  const id = exec("d");
  await q.enqueue({ executionId: id });
  const j = await waitClaim(id, "dead-worker", 300);
  await sleep(500);
  const j2 = await waitClaim(id, "live-worker", 30000);
  assert.equal(j2.id, j.id);
  assert.equal(j2.attempts, 2);
  assert.equal(await q.heartbeat(j.id, "dead-worker"), false, "stale worker must lose the lease");
  await q.complete(j2.id, "live-worker");
});

test("jobs that keep losing their worker are dead-lettered", async () => {
  const id = exec("e");
  await q.enqueue({ executionId: id, maxAttempts: 1 });
  await waitClaim(id, "w-crash", 200);
  await sleep(400);
  const dead = await q.deadLetterExpired();
  assert.ok(dead.some((d) => d.executionId === id));
  assert.equal((await q.jobsFor(id))[0].status, "dead");
});

test("release returns a job to the queue without burning an attempt", async () => {
  const id = exec("f");
  await q.enqueue({ executionId: id });
  const j = await waitClaim(id, "w-stop");
  assert.equal(await q.release(j.id, "w-stop", "shutdown"), true);
  const again = await waitClaim(id, "w-next");
  assert.equal(again.attempts, 1);
  await q.complete(again.id, "w-next");
});

async function waitClaim(executionId, worker, leaseMs = 30000) {
  // other tests' jobs may be in the queue; claim until we get ours, completing strangers back
  for (let i = 0; i < 50; i++) {
    const j = await q.claim(worker, leaseMs);
    if (!j) {
      await sleep(50);
      continue;
    }
    if (j.executionId === executionId) return j;
    await q.release(j.id, worker);
  }
  throw new Error("could not claim job");
}

test.after(() => pool.end());
