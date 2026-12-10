# Engineering audit

Audit of the AegisRun code base as imported (`aegisrun-merged.zip`, first commit on `main`), followed by what Release 1
and part of Release 2 changed. Every finding below was checked against the source. File references point to the
**original** code unless marked "now".

Status legend: **Fixed** (implemented and covered by tests in this repo) · **Open** (still true).

## 1. Architecture as found

```
Next.js route handlers (src/app/api/*)
  └─ orchestrator.js  ── runs INSIDE the web server process (fire-and-forget promise per execution)
       ├─ plan.js        deterministic classification, template plan, plan validation
       ├─ adapters/      mock (scripted), OpenAI-compatible, Gemini
       ├─ tools.js       21 tools, JSON-schema subset validator, risk/policy, shell allowlist
       ├─ sandbox.js     docker | process+netns (unshare -rn + prlimit) | process (no isolation)
       ├─ verify.js      pytest, syntax, imports, pyflakes, JSON config, git-diff, custom commands
       ├─ memory.js      context window + compaction, memories, checkpoints
       ├─ events.js      hash-chained events, in-process EventEmitter for SSE
       └─ report.js, metrics.js, benchmark.js, fixtures.js
PostgreSQL via Drizzle (src/db/schema.ts)
```

The separation between "model proposes" and "harness decides" was already real: the model never executes anything,
every call passes schema validation, an integration gate, a risk × mode × profile policy and (for HIGH/CRITICAL) a human
approval bound to `sha256(tool, args)`. Verification results came from real validator runs. That foundation was kept.

## 2. Verified functionality (before changes)

Confirmed by running the original test suite (28 tests, all passing once invoked correctly) and by reading the code:
path-traversal and symlink rejection, `.git`/`.env` protection, shell metacharacter rejection and command allowlist,
approval hash binding and immutable decisions, secret redaction, prompt-injection sanitising of external content,
hash-chain tamper detection, repeated-failure signatures, mock-provider reactivity to evidence.

## 3. Security findings

| # | Severity | Finding | Where | Status |
|---|---|---|---|---|
| S1 | **Critical** | **Host code execution through git config.** Host-side `git status/diff` ran with `HOME=<workspace>` and read `<workspace>/.git/config`. The workspace (including `.git`) was mounted read-write into the sandbox, so code the agent ran could set `core.fsmonitor`/`core.pager`/hooks and get a program executed **on the host** at the next `git_status`. Reproduced in this audit: a planted `core.fsmonitor` created a marker file on the host. | `tools.js git()`, `fixtures.js gitInit()`, `sandbox.js` docker `-v root:/workspace:rw` | **Fixed**: hardened git invocation (`GIT_CONFIG_GLOBAL=/dev/null`, HOME outside workspace, `core.fsmonitor=false`, `core.hooksPath=/dev/null`, `core.pager=cat`, ...) and `.git` re-mounted **read-only** in every container. Regression test: `tests/unit/sandbox-hardening.test.mjs` "host-side git cannot be made to run code". |
| S2 | High | **Not fail-closed.** Without Docker (or without the image) `detectBackend()` silently fell back to `process` — a host child process with full read access to anything the server user can read. Only labelled "DEGRADED" in the UI. | `sandbox.js detectBackend()` | **Fixed**: no secure backend → execution blocked, reason + setup instructions recorded as `sandbox.unavailable` in the audit trail, execution FAILED with `sandbox_unavailable`. Host mode exists only as `AEGIS_SANDBOX=unsafe-process` + `AEGIS_ALLOW_UNSAFE_SANDBOX=1`, is labelled UNSAFE, and is refused when `NODE_ENV=production`. |
| S3 | High | **Timeouts did not stop containers.** On timeout/output overflow the code killed the `docker` CLI process; with `docker run --rm` the container keeps running. | `sandbox.js killTree()` | **Fixed**: every container is named and removed with `docker rm -f`. Test: "timeouts kill the container". |
| S4 | High | **Acceptance oracle writable by executed code.** File tools refused test paths, but anything run in the sandbox (pytest plugins, `run_python`) could rewrite tests or add a `conftest.py`. The only check was `git diff` on the same workspace, whose `.git` the code could also rewrite. | `verify.js` git_diff check | **Fixed**: protected files are copied at creation to a vault outside the runs root; tests run in a snapshot with the vault restored and agent-added protected files removed; separate `protected_integrity` validator; protected paths mounted read-only in containers. Tests: `protected-vault.test.mjs`, container test. |
| S5 | Medium | **Denial bypass.** Only the exact action hash was remembered. After `delete_file x` was rejected, `shell rm x`, `mv x y` or `write_file x ""` were new hashes and could run. | `orchestrator.js runAction` | **Fixed**: effect classification (`actionEffect`) + `bypassCheck` before execution, plus a post-execution guard that restores denied-target files changed indirectly (e.g. by a script) and emits `security.bypass_blocked`. Tests: `bypass.test.mjs`. |
| S6 | Medium | **Silent mock default.** `POST /api/executions` and `createExecution` defaulted to the mock provider when none was given. | `api/executions/route.js`, `orchestrator.js` | **Fixed**: provider is required; mock only when named explicitly. |
| S7 | Low | Dangling symlinks were not rejected (writing through one creates a file at its target); `.npmrc`, `.pypirc`, `.netrc`, `*.p12` were readable. | `sandbox.js resolveInWorkspace` | **Fixed** + tests. |
| S8 | Low | Container user came only from the image; no `--user`, `--ipc none`, `--memory-swap`, file-size/nofile ulimits, `noexec` tmpfs. | `sandbox.js` | **Fixed** (`buildDockerArgs`, unit-tested flag set; container test checks uid ≠ 0). |
| S9 | High | **No authentication, authorization, RBAC, tenant isolation or rate limiting** on any API route. Anyone who can reach the port can start executions and decide approvals. | all routes | **Fixed**: hashed API tokens (bearer or HttpOnly SameSite=Strict cookie with same-origin check), four roles, workspace scoping (out-of-scope = 404), execution ownership, optional separation of duties, per-token and failed-login rate limits in PostgreSQL, approver identity recorded. Not done: SSO/OIDC, per-tenant databases. |
| S10 | Medium | Worker hosts control the Docker daemon (socket or `DOCKER_HOST`). A container escape on such a host is a host compromise. | deployment | **Open / documented** — use rootless Docker or gVisor (`AEGIS_SANDBOX_RUNTIME=runsc`, supported and fail-closed when missing). |
| S11 | Low | Secret redaction is pattern-based. | `util.js` | Open (documented). |

## 4. Reliability findings

| # | Finding | Status |
|---|---|---|
| R1 | **Executions ran inside the HTTP server process** (`startExecution` fire-and-forget, in-memory `globalThis` state). Two server instances would both "resume" the same execution after restart (`bootRecovery` had no ownership). | **Fixed**: PostgreSQL job queue with `FOR UPDATE SKIP LOCKED` claims, leases + heartbeats, fencing checks at every step, idempotency keys, one live job per execution (partial unique index), dead-letter after `max_attempts`, orphan sweep, standalone worker process with graceful shutdown. Tests: `tests/integration/queue.test.mjs`, SIGKILL crash test. |
| R2 | State machine allowed `RUNNING → COMPLETED`; `resume` bypassed the table; transition reasons were not persisted. | **Fixed**: 17-state machine (`state-machine.js`); COMPLETED only from VERIFYING; every transition persisted in `state_transitions` with reason + actor and in the hash chain; conditional UPDATE prevents concurrent transitions. |
| R3 | COMPLETED meant "all plan steps finished". A plan without a verify step could complete unverified. | **Fixed**: plans always get a verify step; final acceptance gate over recorded evidence (`acceptance.js`). |
| R4 | Event `seq` came from `SELECT max(seq)` + insert, serialized only in-process. Two processes could fork the chain. | **Fixed**: unique `(execution_id, seq)` index; single driver per execution enforced by leases. |
| R5 | No limit on total model tokens per execution (only a context window budget). | **Fixed**: `maxTotalTokens` → `BUDGET_EXCEEDED`. |
| R6 | No pause. | **Fixed**: pause at step boundary after a checkpoint; resume via queue. |
| R7 | Documented test command `node --test tests/` fails on Node 22 (directory argument). | **Fixed**: `npm test` (`scripts/run-tests.mjs`). |
| R8 | Migration journal listed only `0000`; setup used `drizzle-kit push --force` (can drop columns). | **Fixed**: `scripts/migrate.mjs` applies `drizzle/*.sql` once each with checksums; `--check` for CI. |
| R9 | Resume after a crash re-runs the interrupted step. Non-idempotent tools inside it may run twice. | **Open / documented** in `RECOVERY_MODEL.md`. Approval-gated actions are re-approved after a restart (pending approvals are cancelled on resume). |
| R10 | Checkpoints are coarse (per step). Workspace snapshots per checkpoint, rollback and fork are not implemented. | **Fixed**: git-object snapshots per checkpoint, rollback of PAUSED executions, fork from any checkpoint. |
| R11 | Timestamps mixed DB-server-local `now()` defaults with Node-written values in each process's local zone (`timestamp without time zone`), so times disagreed whenever timezones differed (found in a live check: 5½ h skew). | **Fixed**: UTC parser for type 1114, UTC input serialisation, `TimeZone=UTC` per session. Rows written before this fix may be offset by the old server timezone. |

## 5. Performance

* One container per command: on this host a `docker run` of the sandbox image adds a few hundred milliseconds per command. The demo repair (≈30 sandboxed commands) completes in ≈6 s with the mock model. A long-lived per-execution container would cut this; not done.
* Each verification round copies the workspace into a snapshot. Fine for small repositories; large ones need reflinks/overlayfs. **Open.**
* `emit()` reads the last event before each insert; `listEvents()` loads all rows then filters in JS. **Open** (fine at current volumes).

## 6. Technical debt

* TypeScript sources in a JS project (`schema.ts`, `db/index.ts`, `next.config.ts`, `health/route.ts`, `tsconfig.json`). **Fixed** (migrated to JS, `jsconfig.json`).
* Harness modules imported the database through the `@/` alias, so they could not run in plain Node (worker/CLI/tests). **Fixed** (relative imports inside `src/lib/harness`).
* Verification is Python-only. **Open.**
* Context accounting uses a 4-characters-per-token estimate. **Open.**
* No CLI or SDK; only the web API. **Fixed** (SDK with local and remote transports, CLI on the SDK).

## 7. Test coverage

| Area | Before | Now |
|---|---|---|
| Unit + security | 28 | 68 (incl. real-container adversarial tests) |
| Integration (DB, queue, worker processes, sandbox) | 0 | 14 |
| Browser E2E | 0 | 0 — **open** |
| Live provider contract tests | 0 | 0 — **open** (no keys) |

Actual results are in `docs/TESTING.md`.

## 8. Prioritised roadmap

See `docs/ROADMAP.md` for the implementation-completion matrix against the full upgrade specification.
