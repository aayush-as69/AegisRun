# Testing

## Command

```bash
npm test
```

`scripts/run-tests.mjs` runs:

1. **Unit + security** (`tests/unit/*.test.mjs`): always. Container tests need Docker and the sandbox image; without them they
   are reported as **skipped with the reason**, never as passed.
2. **Integration** (`tests/integration/*.test.mjs`): against `TEST_DATABASE_URL` (else `DATABASE_URL`) after applying
   migrations. Uses real PostgreSQL, the real queue, real worker processes and the real sandbox. Skipped with a reason if
   no database is reachable. **The test database is written to** — point it at a throwaway database.

3. **Browser end-to-end** (`tests/e2e/*.e2e.mjs`, also `npm run test:e2e`): Playwright's Chromium against a real
   `next start` server plus a separate `aegisrun worker` process, on the same database and the real sandbox. Needs a
   production build (`npm run build`) and Chromium (`npx playwright install chromium`); otherwise it is reported as
   skipped with the reason. In CI (`CI=1`) a skipped browser suite fails the run.

Exit code is non-zero on any failure. `AEGIS_TEST_VERBOSE=0` hides failure details.

## Latest result (this repository, 2026-12-11)

Environment: Linux, Node 22.23, PostgreSQL 16, Docker 29.10 (runc), sandbox image assembled from the host's Python 3.13,
Node 22 and Go 1.24 because Docker Hub was unreachable from the build host (the published `sandbox.Dockerfile` is what CI
builds). The full run takes about 35 minutes, mostly real container and toolchain work.
The Benchmark Lab page was checked in a real browser at desktop and phone width (no horizontal scroll) and its report
download returned the Markdown report.
The Tool registry page was checked in a real browser with two MCP servers registered (health check, allowlists, filters).

The diff viewer was also checked in a real browser (Playwright) against a completed run: sign-in, Changes tab, file
switching, unified and side-by-side views, verification chips, and the audit badge.

Full run after the context-engineering changes, before the palette fix:

```
== unit + security: 140/140 passed, 0 failed, 0 skipped
== integration: 46/46 passed, 0 failed, 0 skipped
== e2e: 4/5 passed, 1 failed, 0 skipped
   not ok 3 - command palette: Ctrl+K finds pages and executions and is keyboard-operable
   error: '... | typed: "securityexec_d4b8724107" | palette: esc Nothing matches.'
TOTAL: 190/191 passed, 1 failed, 0 skipped
```

**Palette failure: found and fixed.** The palette test failed 1 time in 5. Once the test reported what the palette
showed, the next failure printed `typed: "securityexec_…"`: a reopened palette kept the previous query, because the
query was cleared by an effect that ran after the box was already visible, so fast typing was appended to the old
text. The dialog is now created fresh on every opening, the test asserts that a reopened palette starts empty, and the
browser suite then passed 25 of 25 runs (5 runs × 5 tests).

A live check against `next start` also confirmed: 401 without a token, 403 for a viewer creating an execution, 400
without an explicit provider, an `Idempotency-Key` repeat returning the same execution, the inline worker driving it,
and the session cookie being HttpOnly + SameSite=Strict.

Also run: `npm run lint` (0 problems), `next build` (succeeds), `npm audit --omit=dev --audit-level=high` (0 vulnerabilities),
`node scripts/migrate.mjs --check` on a migrated database (nothing pending).

## What is covered

| Suite | Highlights |
|---|---|
| `state-machine` | every spec state exists; terminal states have no exits; COMPLETED only from VERIFYING; every non-terminal state can fail/cancel and reach COMPLETED only via VERIFYING; PAUSED only via RESUMING; legacy PENDING |
| `acceptance` | no evidence / baseline-only / failing latest round / missing integrity / changes after verification / contract-required validator / missing exit code all block completion |
| `bypass` | denied delete cannot be re-achieved via `rm`, `mv`, `rm <parent>`, `write_file ""`; unrelated actions still allowed; network denials |
| `protected-vault` | vault outside runs root; weakened assertion, deleted oracle file, planted `conftest.py` detected; snapshot restores oracle and drops added files; vault tampering detected |
| `sandbox-hardening` | fail-closed with nothing executed; unsafe mode needs acknowledgement and is refused in production; missing gVisor runtime blocks; docker flag set and no socket; dangling/escaping symlinks; credential files; **host git cannot be made to run planted config**; real containers: no network, read-only root, non-root, protected paths and `.git` read-only, socket unreachable, timeout removes container, PID limit, memory kill, output flood, disk quota |
| `security` (original, kept) | traversal, protected paths, shell injection, dangerous commands, redaction, forged arguments, approval hash binding, policy matrix, prompt injection, audit tamper detection, failure signatures |
| `plan-integrations`, `ui-presenters` (original, kept) | classification, plan validation, integration adapters against stubbed fetch, presenters |
| `queue` (integration) | idempotent enqueue, one live job per execution, concurrent claims never collide, fenced heartbeat/complete, expired lease reclaim + old owner fenced out, dead-letter, release without burning an attempt |
| `auth-policy` | role × permission matrix, workspace scope (admin included), operator ownership, separation of duties, credential extraction, auth cannot be disabled in production |
| `providers` | request shape and parsing for OpenAI, Anthropic, Gemini, OpenRouter, Ollama, custom; error classification; Retry-After; retry events; explicit fallback; no mock fallback; outage without fallback fails; circuit breaker open/half-open and fast-skip; per-role routing; unconfigured providers rejected; cost only from configured prices |
| `config` | template valid; unknown/mistyped keys rejected; policies; YAML = JSON; relative workspace |
| `snapshot` | snapshot captures edits/new/ignored files without moving HEAD or the index; byte-identical restore incl. removals; fork clone keeps original HEAD; bad ids rejected |
| `auth` (integration) | hashed storage, revocation, expiry, 401/403, scoped 404, ownership, cookie same-origin, DB-shared rate limits, failed sign-in throttling, **successful sign-ins and credential-less requests never count as failures**, approver identity recorded |
| `sdk-cli` (integration) | local directory import (secrets and node_modules skipped, source untouched), COMPLETED via gate, unfixable defect → FAILED with independent re-verification, JSONL export, Node project verified with its own `npm test`, git workflow on a verified run (diff, patch, PR body; apply refused for non-local), live GitHub import that correctly ends FAILED ("no functional check ran"), CLI plan/run exit codes/status/export, usage errors |
| `checkpoints` (integration) | every step checkpoint has a snapshot; pause → rollback to an earlier checkpoint → resume → COMPLETED with restored digest; rollback refused unless PAUSED; fork resumes (not re-plans), own vault and run dir, source untouched, chains valid; fork refused while running |
| `ecosystems` | detection for 6 ecosystems; Node validators from scripts (placeholder ignored, missing deps flagged); install plans; toolchain commands allowed but installs/downloads denied; sealed `package.json` scripts; **real** `npm test` pass/fail and a rewritten `"test": "exit 0"` still failing; installed `node_modules` reaching the snapshot; **real** `go build/vet/test`; a missing toolchain is "could not run", never a pass |
| `gitflow` | change list and patch exclude harness files and caches; apply to source; branch + commit as the repository's own user, no tool attribution, no remote; refusals (unverified, changed-since-import, file added in source, dirty repo, not imported, bad branch name); PR body from evidence |
| `tool-registry` | complete manifests for all built-ins; validation (names, semver, unknown permissions, timeouts, external side effects, non-idempotent external below HIGH); built-ins cannot be replaced; registered tools go through policy and dispatch; MCP tools hidden and denied without opt-in; plugin loading (good, invalid, throwing); output schemas |
| `mcp` | config validation; only referenced env vars resolved; sandbox spawn spec (no network, read-only, no secret on argv, no docker socket); discovery with pagination registers only allowlisted tools, reports withheld and missing, conservative defaults, per-tool overrides; **injected text in tool descriptions and schema descriptions withheld**; results wrapped and injection lines removed; server sees only declared env; timeouts; crash → restart → restart limit; health; **real sandboxed server in a container without network** |
| `mcp-execution` (integration) | **injected MCP output is stored with the call, emitted as `security.injection_detected`, listed by the Security Center (admin-only token data withheld otherwise), and every model call of the run carries a context profile**; in a real execution: LOW-risk MCP tool runs, HIGH-risk needs approval, **second attempt of a non-idempotent external action requires reconciliation**, tools of a non-enabled server blocked, server-declared schema enforced, tool version/source/action hash recorded; without opt-in nothing is callable; unknown servers rejected at creation |
| `bench-stats` | Wilson interval against reference values (incl. 0/n, n/n); sample standard deviation; exact sign test; false claims, pass^k and refusal of partial cost sums; pairing by scenario and trial, not run order; reports labelled simulated, only modes that ran, reproduce command |
| `benchmark` (integration) | ablations refused for non-benchmark executions; batch validation; **5 modes × 2 scenarios × 2 trials on the real engine**: the harness recovers the regression, the basic agent and no-verification ablation make false claims there (and their executions are still never COMPLETED), no-recovery fails honestly, every mode fails `spec_gap` and the full harness claims success on it; report route requires auth and returns every raw row; Node scenario judged with `node --test` |
| `context-policy` | every step's tools exist; research tools never offered to repository steps and edits never to verification; plugin/MCP tools offered only where the agent acts; compact list under 60% of the full one with names preserved; wire drops the duplicate current step and step actions already in recent actions without mutating the harness context; `search_code` literal (regex syntax inert), skips `.env`, dependencies and binaries, refuses `..`; `find_symbol` across Python, TypeScript and Go incl. methods, interfaces and types; schema `pattern` enforced, invalid patterns reported, MCP patterns removed while an argument named `pattern` is kept |
| `ui-backends` | context profile measured on the exact provider payload (ledger trimmed to 40, unknown fields counted, memory content not copied, display order); Command Center attention items and their order; Security Center posture findings, blocked-action severity, incident summaries, window clamping |
| `e2e` (browser) | wrong token refused and right one lands on the Command Center; an execution queued over the API, approved by clicking **Approve once** on the Approvals page, finishes COMPLETED; its Context tab lists one profile per model call and its Changes tab shows the diff; Ctrl+K palette finds a page and an execution by id and closes on Escape; Security Center shows token hygiene to an admin and not to a viewer; six pages at phone width have no horizontal scroll; no uncaught page errors |
| `orchestrator` (integration) | repo repair completes only via VERIFYING with gate evidence and valid chain, every transition has a reason; read-only task ends FAILED with no modification; fail-closed blocks before any tool runs; BUDGET_EXCEEDED; pause → PAUSED stays paused → resume → COMPLETED; **SIGKILL of a real worker process → another worker resumes from checkpoint → COMPLETED, same job, chain valid**; duplicate submissions; no implicit provider |

## Not covered (open)

Live provider tests (no credentials; adapters are tested against recorded request/response
shapes only), the web API routes through an HTTP test harness (the shared guard is tested directly, plus one manual
live check), migration down-paths, benchmark runs against a real provider, chaos tests beyond worker crash and lease loss.

## Bugs these tests found in this round

* **Sign-in throttling counted successful sign-ins.** Every sign-in, including correct ones, was added to the
  failed-sign-in limit, and clients without a proxy header all share one key, so 20 successful sign-ins in a minute
  locked everyone out. Found by the browser suite signing in repeatedly; fixed and covered by an integration test.
* **Command palette kept the previous search.** Reopening it and typing quickly appended to the old query. Found by
  the browser suite after its failure output was improved; fixed by mounting the dialog fresh each time.
* **Test isolation.** An execution left queued in the shared test database by an interrupted run was re-enqueued by
  orphan recovery and starved the single-slot test worker. Worker-based suites now start from an idle queue.
