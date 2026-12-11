// Execution worker: claims jobs from the durable queue, drives executions, heart-beats its leases.
// Used by the standalone worker process (src/worker/index.js), the CLI, and optionally inside the web server
// (AEGIS_INLINE_WORKER=1, for single-process local development). All three use the same engine.
import os from "node:os";
import crypto from "node:crypto";
import * as queue from "./queue.js";
import { driveExecution, failExecution, recoverOrphans } from "./orchestrator.js";
import { log, sleep } from "./util.js";

const TERMINAL_OR_PAUSED = new Set(["COMPLETED", "FAILED", "CANCELLED", "BUDGET_EXCEEDED", "PAUSED"]);

export function createWorker({
  id = `worker_${os.hostname().replace(/[^a-z0-9]/gi, "").slice(0, 20)}_${process.pid}_${crypto.randomBytes(3).toString("hex")}`,
  concurrency = Number(process.env.AEGIS_WORKER_CONCURRENCY || 2),
  pollMs = Number(process.env.AEGIS_WORKER_POLL_MS || 500),
  leaseMs = queue.DEFAULT_LEASE_MS,
  sweepEveryMs = 15_000,
  orphanGraceMs = 30_000,
} = {}) {
  const running = new Map(); // jobId -> { executionId, promise, timer, lost }
  let stopping = false;
  let loopPromise = null;
  let lastSweep = 0;
  const stats = { claimed: 0, completed: 0, lost: 0, released: 0, deadLettered: 0, errors: 0 };

  async function sweep() {
    lastSweep = Date.now();
    for (const job of await queue.deadLetterExpired()) {
      stats.deadLettered++;
      log("warn", "worker.dead_letter", { worker: id, job: job.id, executionId: job.executionId });
      await failExecution(job.executionId, `execution abandoned: its job exhausted ${job.maxAttempts} attempts without a live worker (dead-lettered ${job.id})`).catch(() => {});
    }
    await recoverOrphans({ graceMs: orphanGraceMs });
  }

  function handle(job) {
    stats.claimed++;
    const entry = { executionId: job.executionId, lost: false, timer: null, promise: null };
    entry.timer = setInterval(async () => {
      try {
        if (!(await queue.heartbeat(job.id, id, leaseMs))) {
          entry.lost = true;
          clearInterval(entry.timer);
          log("warn", "worker.lease_lost", { worker: id, job: job.id, executionId: job.executionId });
        }
      } catch (e) {
        log("warn", "worker.heartbeat_failed", { worker: id, job: job.id, error: e.message });
      }
    }, Math.max(1000, Math.floor(leaseMs / 3)));
    entry.promise = (async () => {
      try {
        const r = await driveExecution(job.executionId, { workerId: id, jobId: job.id });
        if (r.outcome === "lease_lost" || entry.lost) {
          stats.lost++;
          return;
        }
        if (TERMINAL_OR_PAUSED.has(r.outcome)) {
          await queue.complete(job.id, id, { status: "done", error: r.outcome === "FAILED" ? r.message || null : null });
          stats.completed++;
        } else if (!stopping) {
          // Driver returned in a non-terminal state without suspending (should not happen): retry later.
          await queue.release(job.id, id, `driver returned in state ${r.outcome}`);
          stats.released++;
        }
      } catch (e) {
        stats.errors++;
        log("error", "worker.job_failed", { worker: id, job: job.id, error: e.message });
        await queue.release(job.id, id, `worker error: ${e.message}`).catch(() => {});
      } finally {
        clearInterval(entry.timer);
        running.delete(job.id);
      }
    })();
    running.set(job.id, entry);
  }

  async function loop() {
    log("info", "worker.started", { worker: id, concurrency, leaseMs });
    while (!stopping) {
      try {
        if (Date.now() - lastSweep > sweepEveryMs) await sweep();
        if (running.size < concurrency) {
          const job = await queue.claim(id, leaseMs);
          if (job) {
            handle(job);
            continue;
          }
        }
      } catch (e) {
        stats.errors++;
        log("error", "worker.loop_error", { worker: id, error: e.message });
      }
      await sleep(pollMs);
    }
  }

  return {
    id,
    stats,
    running,
    start() {
      if (!loopPromise) loopPromise = loop();
      return this;
    },
    /** Graceful shutdown: stop claiming, wait up to graceMs, then hand unfinished jobs back to the queue. */
    async stop({ graceMs = 10_000 } = {}) {
      stopping = true;
      await loopPromise;
      const deadline = Date.now() + graceMs;
      while (running.size && Date.now() < deadline) await sleep(100);
      for (const [jobId, entry] of running) {
        clearInterval(entry.timer);
        if (await queue.release(jobId, id, "worker shutting down").catch(() => false)) stats.released++;
      }
      await globalThis.__aegisMcp?.closeAll?.().catch(() => {}); // stop MCP server processes/containers this worker started
      log("info", "worker.stopped", { worker: id, ...stats, unfinished: running.size });
    },
    sweep,
  };
}

let inline = null;
/** Single in-process worker for local development (AEGIS_INLINE_WORKER=1). */
export function ensureInlineWorker() {
  if (process.env.AEGIS_INLINE_WORKER !== "1") return null;
  if (!globalThis.__aegisInlineWorker) globalThis.__aegisInlineWorker = createWorker({ concurrency: Number(process.env.AEGIS_WORKER_CONCURRENCY || 2) }).start();
  inline = globalThis.__aegisInlineWorker;
  return inline;
}
