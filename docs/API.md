# AegisRun HTTP API

All endpoints are JSON unless noted. No endpoint ever returns API keys or other secrets.

| Method | Path | Description |
|---|---|---|
| GET | `/api/health` | Liveness + database check. |
| GET | `/api/metrics` | Dashboard aggregates (totals, recovery rate, tool usage, recent failures). |
| GET | `/api/workspaces` | Authorized workspaces and demo task presets. |
| GET | `/api/settings` | Providers (configured yes/no), integrations, tool registry, profiles, sandbox status, retry policy. |
| GET | `/api/executions?kind=task` | List executions. |
| POST | `/api/executions` | Create an execution and enqueue it for a worker. `provider` is required. Optional `Idempotency-Key` header (a repeat returns the original execution, 200). Returns `{id, execution:{id}, job:{id,status,duplicate}}` (202). |
| GET | `/api/executions/:id` | Full trace: execution, steps, toolCalls, verifications, approvals, events, chain integrity, checkpoints, context snapshot. |
| GET | `/api/executions/:id/stream` | **Server-Sent Events**. Replays persisted events, then streams live ones. `?after=<seq>` or `Last-Event-ID` resumes. Closes after `execution.finished`. |
| POST | `/api/executions/:id/control` | `{"action":"pause"\|"resume"\|"cancel","reason":""}`. Pause checkpoints at the next step boundary; resume re-queues from the latest checkpoint. |
| GET | `/api/executions/:id/audit` | Downloadable JSON audit export: hash-chained events + integrity verdict. |
| GET | `/api/approvals?status=pending` | Approval requests with the exact bound action. |
| POST | `/api/approvals/:id` | `{"decision":"approve"\|"reject"\|"modify"\|"cancel","note":"","modifiedArgs":{...}}`. Decisions are immutable (409 if already decided). `modify` with `modifiedArgs` is schema-validated, must differ from the original, and yields a fresh approval bound to the new hash. |
| GET | `/api/integrations` | Crustdata/Olostep status and a usage ledger derived from audited tool calls. |
| POST | `/api/integrations` | `{"provider":"crustdata"\|"olostep"}` operator connectivity probe (not an agent action). |
| POST | `/api/demo` | `{"workflow":"repo"\|"approval"\|"intel"}` starts a one-click demo run. |
| POST | `/api/executions/:id/cancel` | Alias of `control` with `cancel`. |
| GET | `/api/memory?workspace=&query=` | Workspace memories, checkpoints, compaction history; `query` returns scored retrieval. |
| POST / DELETE | `/api/memory` | Add a manual memory / delete one (`?id=`) or all (`?workspace=`). |
| GET | `/api/benchmarks?batch=` | Measured benchmark results, per-scenario and overall. |
| POST | `/api/benchmarks` | `{"provider":"mock","repeats":1,"scenarios":[...]}` starts a batch (202). Poll `GET` for progress. |

## `POST /api/executions`

```json
{
  "task": "Inspect this repository ...",
  "workspace": "demo-repo",
  "mode": "observe | assisted | autonomous",
  "profile": "strict | standard | research",
  "provider": "mock | openai | gemini",
  "model": "optional model id",
  "retryLimit": 3,
  "tokenBudget": 6000,
  "verifyCommands": ["python -m pytest -q tests/test_pricing.py"]
}
```

## Event types (SSE `data` is `{seq,type,payload,ts,hash}`)

`execution.created`, `state.changed`, `task.classified`, `workspace.inspected`, `memory.retrieved`, `plan.created|invalid|fallback`,
`model.call|error`, `step.started|completed|failed`, `tool.started|finished|failed|blocked|awaiting_approval`,
`approval.requested|decided`, `verification.finished`, `baseline.captured`, `failure.detected|diagnosed`, `recovery.scheduled`,
`context.compacted`, `checkpoint.saved`, `report.generated`, `execution.resumed`, `execution.recovered_after_restart`, `execution.finished`.

## State machine

See `docs/EXECUTION_LIFECYCLE.md`: `CREATED → QUEUED → PLANNING → VALIDATING_PLAN → RUNNING ⇄ WAITING_FOR_APPROVAL / VERIFYING / DIAGNOSING → RECOVERING → RETRYING / CHECKPOINTING → PAUSED → RESUMING`, terminal `COMPLETED | FAILED | CANCELLED | BUDGET_EXCEEDED`. COMPLETED only from VERIFYING. `GET /api/executions/:id` includes `transitions` (from, to, reason, actor, at).
Only `orchestrator.js#transition()` mutates state; illegal transitions throw.
