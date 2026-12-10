# Recovery model

What AegisRun guarantees after failures, and what it does not.

## Failure classes (orchestrator)

`tool_failure`, `validation_failure`, `planning_failure`, `permission_denied`, `infrastructure_failure`,
`sandbox_unavailable`, `resource_exhausted` (memory/PID kill or disk quota), `budget_exceeded`.

* `permission_denied` and `sandbox_unavailable` are never retried.
* Other failures go `DIAGNOSING → RECOVERING → RETRYING → RUNNING` with exponential backoff, up to `retryLimit`.
* An identical failure signature after a recovery attempt stops the execution (loop detection).
* A validation failure sends execution back to the latest fix step; tool/infrastructure failures retry the failing step.

## Process crashes

| Event | Behaviour | Tested |
|---|---|---|
| Worker process killed (SIGKILL) mid-execution | Lease expires, another worker reclaims the same job, `RESUMING`, continues from the latest step checkpoint. Audit chain stays valid. | `tests/integration/orchestrator.test.mjs` (real child process, SIGKILL) |
| Worker partitioned but still running | Its lease is reclaimed; at the next fencing check it finds it no longer owns the execution and stops without writing state. | `queue.test.mjs` (fencing) |
| Graceful shutdown (SIGTERM) | Stop claiming, wait for grace period, release unfinished jobs to the queue. | manual |
| Web server restart | No effect on running executions (they are on workers). Orphan sweep re-queues active executions without a job. | — |
| Job keeps losing its worker | After `max_attempts` the job is dead-lettered and the execution fails with an explicit reason. | `queue.test.mjs` |

## Exactly-once: not claimed

Recovery restarts **the interrupted step**. Anything that step did before the crash may happen again:

* Workspace edits are idempotent in practice (the step re-runs against the workspace as left), and the final state is
  always re-verified by the acceptance gate.
* Approval-gated actions: pending approvals without a recorded tool call are cancelled on resume, so the action must be
  approved again. An approval never carries over to a different action hash.
* External side effects (Crustdata/Olostep requests) may be repeated. They are read-only lookups; nothing in the current
  tool set performs non-idempotent external writes. Any future tool with non-idempotent side effects must be declared as
  such and require reconciliation or approval before a retry (planned with the tool plugin manifest, see ROADMAP.md).

## Checkpoints, rollback and fork

Every step checkpoint (and pause checkpoint) stores a **workspace snapshot**: a git commit of the whole working tree
(ignored files included) built from a private index and kept under `refs/aegis/checkpoints/…`. `HEAD` and the real index
never move, so the git-diff validator still compares against the original import (`src/lib/harness/snapshot.js`).

* **Rollback** (`rollbackExecution`, CLI `rollback`, API `control {action: "rollback"}`): only for PAUSED executions.
  The workspace is made byte-identical to the snapshot (files rewritten, extra files removed), later steps are reset to
  pending, a `rollback` checkpoint copy becomes the resume point, and `workspace.restored` records the digest.
* **Fork** (`forkExecution`, CLI `fork`, API `POST /fork`): from a finished or PAUSED execution. The new execution gets
  its own run directory (the original import as `HEAD`, the snapshot as the working tree), a copy of the **original**
  acceptance vault, the plan and context up to the checkpoint, its own audit chain, and optionally another provider.
  Approvals are never copied. It starts in `RESUMING`, not `PLANNING`, and earlier steps are not re-executed.

Tested in `tests/unit/snapshot.test.mjs` and `tests/integration/checkpoints.test.mjs`.

## Provider failures

Retries with backoff and `Retry-After`, per-provider circuit breakers and explicit fallback chains, all visible in the
trace (`MODEL_ADAPTER_GUIDE.md`). A provider outage with no fallback fails the model call; it is never replaced by the
simulated provider.

## Not yet implemented

Fine-grained rollback inside a step, automatic rollback as a recovery strategy, oscillation detection beyond repeated
failure signatures.
