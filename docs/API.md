# AegisRun HTTP API

All endpoints are JSON unless noted. No endpoint ever returns API keys or other secrets.

## Authentication

Every endpoint except `GET /api/health` requires a token: `Authorization: Bearer aeg_…`, or the `aegis_session` cookie
set by `POST /api/auth/session` (HttpOnly, SameSite=Strict, 12 h; cookie-authenticated writes must be same-origin).
Create tokens with `aegisrun token create` or `POST /api/tokens` (admin).

| Role | Can |
|---|---|
| viewer | read everything in its workspaces |
| operator | viewer + create executions, pause/resume/cancel/rollback **its own**, fork, run benchmarks, write memory |
| approver | viewer + decide approvals (not on executions it created when `AEGIS_APPROVAL_SEPARATION=1`) |
| admin | everything, any execution, tokens, integration probes |

Tokens may be limited to workspaces; executions outside the scope return `404`. Aggregate endpoints (metrics,
benchmarks, memory, integrations) need a token scoped to `*`. Errors: `401` (missing/invalid/expired/revoked token),
`403` (role, scope or ownership), `429` with `Retry-After` (per-token read/write limits; per-client failed sign-ins).
Only a presented-but-invalid credential counts as a failed sign-in: successful sign-ins and requests that carry no
credential at all never do.

| Method | Path | Description |
|---|---|---|
| GET / POST / DELETE | `/api/auth/session` | who am I / exchange `{token}` for the session cookie / sign out |
| GET / POST / DELETE | `/api/tokens` | admin: list / create `{name, role, workspaces?, expiresInDays?}` (secret returned once) / revoke `?id=` |
| GET | `/api/command` | Command Center: non-terminal executions with step progress, worker lease and heartbeat age, pending approvals (oldest first), workers alive in the last two lease periods, queue counts, last-24 h outcomes, and attention items (stalled lease, no live job, slow risky approval, queued work with no worker, dead-lettered jobs, paused runs). Workspace-scoped. |
| GET | `/api/security?days=1..90` | Security Center (token scoped to `*`): posture (sandbox, auth, tools) and findings, incidents (bypass blocked, injection neutralised, sandbox unavailable, reconciliation required, high-risk blocks, protected-file tampering), blocked-action reasons, approval decisions, audit chains of the 20 most recent executions re-verified on request; token hygiene for admins only. |
| GET | `/api/executions/:id/context` | Context Inspector: every model call with the measured profile of what it was sent (tokens per section of the exact provider payload, budget, compaction count, retrieved memory ids, tools offered, ledger entries sent/dropped, failure evidence excerpt) and every compaction. |
| GET | `/api/tools` | every tool manifest (version, source, risk, side effect, idempotency, permissions, timeout), plugin load errors, MCP servers (`?health=1` pings them) |
| GET | `/api/executions/:id/diff` | `{files:[{path,status,additions,deletions,binary}], patch}`; `?file=` one file; `?format=patch` downloads the patch |
| POST | `/api/executions/:id/fork` | `{checkpointId?, provider?, model?}` → new execution continuing from that checkpoint (202) |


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
| POST | `/api/executions/:id/control` | `{"action":"pause"\|"resume"\|"cancel"\|"rollback","reason":"","checkpointId":""}`. Pause checkpoints at the next step boundary; resume re-queues from the latest checkpoint; rollback (PAUSED only) restores the workspace to a checkpoint. |
| GET | `/api/executions/:id/audit` | Downloadable JSON audit export: hash-chained events + integrity verdict. |
| GET | `/api/approvals?status=pending` | Approval requests with the exact bound action. |
| POST | `/api/approvals/:id` | `{"decision":"approve"\|"reject"\|"modify"\|"cancel","note":"","modifiedArgs":{...}}`. Decisions are immutable (409 if already decided). `modify` with `modifiedArgs` is schema-validated, must differ from the original, and yields a fresh approval bound to the new hash. |
| GET | `/api/integrations` | Crustdata/Olostep status and a usage ledger derived from audited tool calls. |
| POST | `/api/integrations` | `{"provider":"crustdata"\|"olostep"}` operator connectivity probe (not an agent action). |
| POST | `/api/demo` | `{"workflow":"repo"\|"approval"\|"intel"}` starts a one-click demo run. |
| POST | `/api/executions/:id/cancel` | Alias of `control` with `cancel`. |
| GET | `/api/memory?workspace=&query=` | Workspace memories, checkpoints, compaction history; `query` returns scored retrieval. |
| POST / DELETE | `/api/memory` | Add a manual memory / delete one (`?id=`) or all (`?workspace=`). |
| GET | `/api/benchmarks?batch=` | Batch list, the selected batch's analysis (per mode, per scenario, paired comparisons, warnings), every run, and the catalog of modes and scenarios. |
| POST | `/api/benchmarks` | `{"provider":"mock","modes":["standalone","agent","harness"],"trials":3,"scenarios":[...]}` starts a batch (202). Modes: `standalone`, `agent`, `harness`, `harness-no-verification`, `harness-no-recovery`; trials 1–10. 400 on an unknown mode/scenario/provider, 409 while another batch runs. Poll `GET` for progress. |
| GET | `/api/benchmarks/:batchId/report?format=json\|md` | Reproducible report as a download. JSON (`aegisrun-benchmark-report/1`) includes the environment and every raw run row; Markdown is computed from the same rows. |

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
