# Roadmap and implementation-completion matrix

Measured against the full upgrade specification (Phases 0–17, Releases 1–6). "Done" means implemented **and** covered by
automated tests in this repository. "Partial" says exactly what exists. Nothing is marked done on the basis of a design alone.

## Release 1 — Secure execution foundation

| Item | Status | Notes |
|---|---|---|
| Repository audit | **Done** | `docs/ENGINEERING_AUDIT.md` |
| Fail-closed sandbox | **Done** | blocked + reasons + instructions + audit event; explicit, labelled unsafe dev mode refused in production |
| Docker isolation: no network, read-only root, non-root, dropped caps, no-new-privileges, CPU/mem/PID/fsize/nofile limits, tmpfs, timeouts, output limits, disk quota, concurrency limit | **Done** | real-container tests |
| gVisor runtime option | **Partial** | supported and fail-closed when missing; not exercised (runsc not installed here) |
| Rootless Docker | **Partial** | detected and reported; not exercised |
| Read-only source snapshots / protected paths read-only | **Done** | `.git` and acceptance files mounted `:ro` |
| Filesystem protection (traversal, symlinks, secrets, protected files) | **Done** | |
| Host-side git code-execution fix | **Done** | found during audit |
| Permission enforcement + denial-bypass prevention | **Done** | effect-based pre-check + post-execution guard |
| Execution state machine (17 states, persisted reasons) | **Done** | |
| Security tests | **Done** | 68 unit/security tests |
| TypeScript → JavaScript | **Done** | |

## Release 2 — Reliable harness core

| Item | Status | Notes |
|---|---|---|
| Durable queue, leases, heartbeats, ownership, fencing, idempotency, dead-letter, stale-worker detection | **Done** | `queue.js`, integration tests |
| Standalone worker process, graceful shutdown, health/readiness | **Done** | |
| Pause / resume | **Done** | |
| Crash recovery (worker SIGKILL, lease expiry) | **Done** | real process kill test |
| Deterministic verification contract + acceptance gate | **Done** | |
| Protected acceptance tests outside the writable workspace | **Done** | vault + snapshot |
| Token budget → BUDGET_EXCEEDED | **Done** | |
| Plan DAG validation + critical path | **Partial** | validation and critical path computed; execution still walks steps in order with parallel research groups; no conditional branches, dynamic replanning or selective re-execution |
| Checkpoint contents per spec (workspace snapshot ref, approvals, resource use) | **Partial** | checkpoints hold context, next step, retries, denials, verify round; no workspace snapshots |
| Rollback, workspace restore, fork from checkpoint | **Not started** | |
| Failure classification / recovery strategies / loop detection | **Partial** | 8 classes, backoff, repeated-signature stop, no retry on denials; no provider switching, rollback strategy or oscillation detection |
| Non-idempotent side-effect reconciliation | **Partial** | documented; no current tool has non-idempotent external writes |

## Release 3 — Model and context intelligence

| Item | Status |
|---|---|
| Providers: OpenAI-compatible, Gemini, mock (explicit only) | **Partial** — existed before; untested without keys |
| Anthropic, Ollama, OpenRouter, custom endpoints, capability registry, routing per task, fallback, circuit breakers, health checks, cost tracking | **Not started** (OpenRouter/Ollama work through the OpenAI-compatible adapter by base URL, untested) |
| Context layers, provider-aware token accounting, hierarchical summaries, provenance | **Not started** (existing compaction kept) |
| Repository intelligence (index, symbols, dependency map, diff awareness) | **Not started** |
| Context Inspector UI | **Not started** |

## Release 4 — Developer ecosystem

Versioned tool plugin manifests, MCP integration, Git-native workflows (import, branches, worktrees, PR prep, diff viewer),
JavaScript SDK, CLI, `aegisrun.yaml`: **not started.** The worker engine is now usable from plain Node (no `@/` aliases,
no Next.js dependency), which is the prerequisite for the CLI and SDK.

## Release 5 — Measurable reliability

| Item | Status |
|---|---|
| Hash-chained audit with tamper detection, JSON export | **Done** (pre-existing), now with unique `(execution, seq)` |
| JSONL export, searchable traces, OpenTelemetry, external anchoring, replay | **Not started** |
| Benchmark Lab 2.0 (12 categories, ablations, repeated trials with variance, real providers) | **Not started**; existing 5-scenario lab re-run on the new engine (raw evidence in `docs/benchmarks/results/`) |
| Chaos engineering / Reliability Lab | **Partial** — worker crash, lease loss, duplicate delivery, fail-closed sandbox are tested; no fault-injection framework or UI |

## Release 6 — Product experience

UI redesign, Execution Command Center, Workflow Studio, command palette, Security Center, Audit Explorer: **not started.**
The existing UI was updated for the new states and pause/resume. Deployment hardening: **partial** (separate web/worker
images, compose, health checks, migrations, backup procedure; images not built here because Docker Hub was unreachable).
Flagship demo scenario: **partial** — repair scenario and "cannot be completed safely" scenario run as integration tests;
no scripted walkthrough with a real model.

## Next steps, in priority order

1. API authentication, RBAC, per-workspace authorization, rate limiting (security gap S9).
2. Workspace snapshots in checkpoints → rollback, restore, fork.
3. Provider layer: Anthropic + capability registry + fallback/circuit breaker + cost tracking, with contract tests.
4. CLI + SDK on the worker engine; `aegisrun.yaml`.
5. Multi-ecosystem verification plugins (npm/Jest/Vitest first).
6. Benchmark Lab 2.0 with real providers and variance reporting.
7. UI rework (Command Center, Context Inspector, Security Center).
