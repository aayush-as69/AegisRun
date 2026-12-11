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
| Checkpoint contents per spec (workspace snapshot ref, approvals, resource use) | **Partial** | context, next step, retries, denials, verify round, workspace snapshot; approvals and resource use are in the DB/events, not in the checkpoint document |
| Rollback, workspace restore, fork from checkpoint | **Done** | git-object snapshot per checkpoint; rollback of PAUSED runs; fork with own vault/run dir/chain |
| Failure classification / recovery strategies / loop detection | **Partial** | 9 classes incl. provider_failure, backoff, repeated-signature stop, no retry on denials, provider fallback; no automatic rollback strategy or oscillation detection |
| Non-idempotent side-effect reconciliation | **Partial** | documented; no current tool has non-idempotent external writes |

## Release 3 — Model and context intelligence

| Item | Status |
|---|---|
| Providers: OpenAI, Anthropic, Gemini, OpenRouter, Ollama, custom OpenAI-compatible, mock (explicit only) | **Done** (contract-tested against recorded shapes; `custom` tested live against Groq — see `docs/benchmarks/REAL_MODEL_PILOT.md`; the others not tested live) |
| Capability listing, per-role routing, explicit fallbacks, circuit breakers, retries + Retry-After, cost tracking from configured prices, provider failures in the trace | **Done** |
| Live provider health probes, automatic context-window/pricing discovery, streaming | **Not started** (prices/windows are configuration by design) |
| Context layers, provider-aware token accounting, hierarchical summaries, provenance | **Not started** (existing compaction kept) |
| Repository intelligence (index, symbols, dependency map, diff awareness) | **Not started** |
| Context Inspector UI | **Not started** |

## Release 4 — Developer ecosystem

| Item | Status |
|---|---|
| JavaScript SDK (local + remote transports) | **Done** |
| CLI (init, run, plan, status, logs, inspect, pause, resume, cancel, approve, approvals, checkpoints, rollback, fork, verify, replay, export, bench, worker, migrate, token) | **Done** |
| `aegisrun.yaml` / JSON, strictly validated | **Done** |
| Local repository import (CLI/SDK only) | **Done** |
| GitHub import (public repos, CLI/SDK), patch export, changed-file tracking, apply to source with conflict detection, branch + commit as the user (never pushes), PR title/body from evidence, diff viewer (unified + side by side, file tree, verification chips) | **Done** |
| Pushing branches / opening PRs on the user's behalf, git worktrees, private-repo import with credentials | **Not started** (pushing needs explicit authorization by design) |
| Versioned tool manifests (all tools), plugin loading with validation, output schemas | **Done** |
| MCP (stdio): explicit registration, discovery, allowlists, sandboxed servers, credential isolation, schema validation, approval, health/restart, untrusted output and metadata | **Done** |
| Reconciliation before retrying non-idempotent external actions | **Done** |
| MCP HTTP/SSE transports, resources/prompts, browser-automation and database-inspection tools | **Not started** |

## Release 5 — Measurable reliability

| Item | Status |
|---|---|
| Hash-chained audit with tamper detection, JSON export | **Done** (pre-existing), now with unique `(execution, seq)` |
| JSONL export, searchable traces, OpenTelemetry, external anchoring, replay | **Not started** |
| Benchmark Lab 2.0 | **Partial.** Done: 5 modes (single-shot, basic tool-calling agent, full harness, two ablations) on one code path; 7 scenarios in 7 categories incl. a Node project and a deliberate spec-gap case the harness loses; up to 10 trials; Wilson CIs, pass^k, mean ± sd, paired sign tests; batch records with commit/fixture hash; JSON + Markdown reports with every raw row; CLI `bench`; tested end to end. Real-model pilot on Groq done (7 runs, two scenarios, free-tier quota). Not done: a full real-model batch, the other roadmap categories, ablations beyond verification/recovery, resumable batches |
| Chaos engineering / Reliability Lab | **Partial** — worker crash, lease loss, duplicate delivery, fail-closed sandbox are tested; no fault-injection framework or UI |

## Release 6 — Product experience

| Item | Status |
|---|---|
| Execution Command Center (live runs with step progress, worker heartbeats, approval queue, attention items) | **Done** — home page, `/api/command` |
| Security Center (posture findings, incidents, blocked-action reasons, approval decisions, live audit re-verification, admin-only token hygiene) | **Done** — `/security`, `/api/security`; prompt-injection detections are now recorded as `security.injection_detected` events |
| Context Inspector (per model call: tokens per section of the exact provider payload, budget, compactions, memories, tools offered) | **Done** — Context tab on every execution |
| Command palette (Ctrl/⌘+K: pages and executions, keyboard-operable) | **Done** |
| Browser end-to-end tests (Playwright, real server + worker + sandbox) | **Done** — `npm run test:e2e`, part of `npm test` and CI |
| Workflow Studio, Audit Explorer, a full visual redesign | **Not started** (the existing visual style is kept) |

The old dashboard is kept as **Insights**. Deployment hardening: **partial** (separate web/worker
images, compose, health checks, migrations, backup procedure; images not built here because Docker Hub was unreachable).
Flagship demo scenario: **partial** — repair scenario and "cannot be completed safely" scenario run as integration tests;
no scripted walkthrough with a real model.

## Security and governance (Phase 9)

| Item | Status |
|---|---|
| Token auth, RBAC (viewer/operator/approver/admin), workspace scoping, execution ownership, separation of duties, rate limiting, approver identity | **Done** |
| Action-bound approval hashes, approval expiry | **Done** (pre-existing, kept) |
| Named execution policies (read-only, approval-required, restricted, research) | **Done** (CLI/SDK/config) |
| SSO/OIDC, custom enterprise policy language, per-tenant isolation beyond workspace scoping | **Not started** |
| Security event dashboard | **Not started** (events exist: `security.bypass_blocked`, `tool.blocked`, `sandbox.unavailable`) |

## Multi-ecosystem verification (Phase 6)

| Item | Status |
|---|---|
| Ecosystem detection; Node (npm test/lint/typecheck/build), Go (build/vet/test) validators run for real in the sandbox | **Done** |
| Rust, Java (Maven/Gradle), C/CMake validators | **Implemented, untested** (toolchains not in the published image; a missing toolchain fails as "could not run") |
| Sealed `package.json` scripts and test-runner configs; `_test.go` protected | **Done** |
| Harness-owned dependency install (`npm ci --ignore-scripts`, network only for that command) | **Implemented**; not exercised against a live registry here |
| Gate refuses executions where only structural checks ran | **Done** |
| HTTP/API assertions, Playwright validators, per-record evidence hashes | **Not started** |

## Context engineering

| Item | Status |
|---|---|
| Step-scoped tool lists, compact tool descriptions for choosing, full schema only for the chosen tool | **Done** — mean context per call 2,161 → 855 tokens on the 7 benchmark scenarios, same outcomes (mock); see `docs/CONTEXT_ENGINEERING.md` |
| Wire de-duplication (current step, this step's actions) | **Done** |
| Repository intelligence: `search_code`, `find_symbol` | **Done** |
| JSON Schema `pattern` enforced; MCP-supplied patterns removed | **Done** |
| Real-model evaluation, recent-action summarisation, repository map | **Not started** |

## Next steps, in priority order

2. Run Benchmark Lab against at least one real provider and publish the report; add security-trap, dependency and flaky-test scenarios.
3. Context engineering, second round: an output-summarisation policy for recent actions and a repository map; evaluate both rounds with a real model.
4. Audit Explorer and Workflow Studio.
5. HTTP/Playwright validators; Rust/Java/C toolchains in an extended sandbox image.
