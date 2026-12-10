# Execution lifecycle

Implementation: `src/lib/harness/state-machine.js` (pure, unit-tested), `orchestrator.js transition()`,
`queue.js`, `worker.js`, `src/worker/index.js`.

## States

```mermaid
stateDiagram-v2
  [*] --> CREATED
  CREATED --> QUEUED : submitted (job enqueued)
  QUEUED --> PLANNING : worker claims job
  PLANNING --> VALIDATING_PLAN
  VALIDATING_PLAN --> RUNNING : DAG + verification contract valid
  VALIDATING_PLAN --> PLANNING
  RUNNING --> WAITING_FOR_APPROVAL
  WAITING_FOR_APPROVAL --> RUNNING
  RUNNING --> VERIFYING
  VERIFYING --> RUNNING : step verification
  VERIFYING --> COMPLETED : acceptance gate passed
  VERIFYING --> DIAGNOSING
  RUNNING --> DIAGNOSING : step failed
  DIAGNOSING --> RECOVERING
  RECOVERING --> RETRYING
  RETRYING --> RUNNING
  RUNNING --> CHECKPOINTING : pause requested
  CHECKPOINTING --> PAUSED
  PAUSED --> RESUMING : resume
  RESUMING --> RUNNING
  RUNNING --> BUDGET_EXCEEDED
  COMPLETED --> [*]
  FAILED --> [*]
  CANCELLED --> [*]
  BUDGET_EXCEEDED --> [*]
```

Also legal from every non-terminal state: `FAILED`, `CANCELLED`, and (except from PAUSED/RESUMING) `RESUMING` — the
crash-recovery edge a new worker uses to re-enter an execution whose previous owner died.

Rules enforced in code and tests:

* **`COMPLETED` is reachable only from `VERIFYING`**, and the orchestrator enters it only after `acceptanceGate()`
  passes on recorded verification evidence.
* Terminal states (`COMPLETED`, `FAILED`, `CANCELLED`, `BUDGET_EXCEEDED`) have no exits.
* `PAUSED` leaves only through `RESUMING`.
* Each transition is a conditional UPDATE (`WHERE status = <the state we read>`), is written to `state_transitions`
  with a reason and actor (`harness`, `human`), and is recorded as `state.changed` in the hash-chained event log.
* Rows from before this release with status `PENDING` are migrated to `CREATED` (and still read as `CREATED`).

## Who drives an execution

The web/API server never runs an execution inside a request. `POST /api/executions` creates it (`CREATED`), seals the
acceptance vault, enqueues a job and returns `202`. Workers do the rest:

1. `claim()` takes one runnable job with `FOR UPDATE SKIP LOCKED` and sets a lease (`AEGIS_LEASE_MS`, default 30 s).
2. The worker heart-beats every lease/3. If a heartbeat fails, the lease is lost.
3. At every step boundary and before every action the orchestrator checks it still owns the lease (`ownsExecution`). A
   worker that lost its lease stops immediately (fencing), without changing state.
4. On a terminal state or `PAUSED` the job is completed. On SIGTERM the worker stops claiming, waits
   `AEGIS_WORKER_GRACE_MS`, then releases unfinished jobs back to the queue.
5. A worker that dies stops heart-beating; after the lease expires another worker claims the same job (attempt + 1) and
   resumes from the latest checkpoint. After `max_attempts` the job is dead-lettered and the execution failed with that reason.
6. An active execution without a live job (e.g. created before a crash between insert and enqueue) is re-queued by the
   orphan sweep.

Duplicate delivery: `idempotency_key` is unique, and a partial unique index allows only one `queued`/`leased` job per
execution, so a duplicate submit returns the existing job. `POST /api/executions` honours an `Idempotency-Key` header.

Deployment modes: `npm run worker` (one or more processes, production), or `AEGIS_INLINE_WORKER=1` to run one worker loop
inside the web server for single-process development. Both use the same queue and engine.

## Controls

`POST /api/executions/:id/control` with `{"action": "pause" | "resume" | "cancel"}`.

* **pause** sets `control = pause_requested`; the driving worker checkpoints at the next step boundary and moves
  `RUNNING → CHECKPOINTING → PAUSED`.
* **resume** moves `PAUSED → RESUMING` and enqueues a job; the worker continues from the checkpoint. It also re-queues an
  interrupted (non-paused) execution that has no live job.
* **cancel** cancels queued jobs and pending approvals; a running worker sees `cancel_requested` at its next check.

## Budgets

* `tokenBudget`: context window size (compaction).
* `maxTotalTokens`: hard limit on model tokens (in + out) for the whole execution → `BUDGET_EXCEEDED`.
* `retryLimit`, `approvalTimeoutMs`, per-tool timeouts, sandbox resource limits.
