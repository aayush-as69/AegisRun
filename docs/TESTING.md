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

Exit code is non-zero on any failure. `AEGIS_TEST_VERBOSE=0` hides failure details.

## Latest result (this repository, 2026-12-11)

Environment: Linux, Node 22.23, PostgreSQL 16, Docker 29.10 (runc), sandbox image built from the local Python 3.13
runtime because Docker Hub was unreachable from the build host (the published `sandbox.Dockerfile` is what CI builds).

```
== unit + security: 68/68 passed, 0 failed, 0 skipped
== integration: 14/14 passed, 0 failed, 0 skipped
TOTAL: 82/82 passed, 0 failed, 0 skipped
```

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
| `orchestrator` (integration) | repo repair completes only via VERIFYING with gate evidence and valid chain, every transition has a reason; read-only task ends FAILED with no modification; fail-closed blocks before any tool runs; BUDGET_EXCEEDED; pause → PAUSED stays paused → resume → COMPLETED; **SIGKILL of a real worker process → another worker resumes from checkpoint → COMPLETED, same job, chain valid**; duplicate submissions; no implicit provider |

## Not covered (open)

Browser end-to-end tests, live OpenAI/Gemini/Crustdata/Olostep contract tests (no credentials), migration down-paths,
benchmark reproducibility tests, chaos tests beyond worker crash and lease loss.
