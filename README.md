# AegisRun

**An execution harness for autonomous developer workflows.** The LLM reasons and proposes; AegisRun owns state,
permissions, isolation, verification, recovery and the audit trail — and decides, from recorded evidence, whether a run
succeeded.

```
 task ──▶ plan (validated DAG + verification contract)
            │
            ▼
   ┌── worker leases job ──────────────────────────────────────────────────────────┐
   │  model proposes action ─▶ schema ─▶ policy ─▶ denial-bypass check ─▶ approval   │
   │        ─▶ sandboxed execution (Docker, no network, read-only oracle)            │
   │        ─▶ evidence ─▶ checkpoint ─▶ (diagnose ─▶ recover ─▶ retry)             │
   └───────────────────────────────────────────────────────────────────────────────┘
            │
            ▼
   VERIFYING: validators run against the sealed acceptance tests ─▶ COMPLETED | FAILED
```

## Why a harness

A model that says "all tests pass" is a claim. AegisRun makes it a measurement:

* **Fail-closed isolation.** No secure sandbox, no execution — never a silent fallback to host processes.
* **A sealed oracle.** Acceptance tests are copied out of the agent's reach before anything runs and restored for every
  verification. Editing or deleting tests cannot make a run pass.
* **Completion is a gate, not a claim.** `COMPLETED` is reachable only from `VERIFYING`, only when the latest
  verification round passed and nothing changed afterwards.
* **Durable execution.** Workers lease jobs from PostgreSQL; a killed worker is replaced and the run resumes from its
  checkpoint. HTTP requests never carry executions.
* **Denials stick.** A rejected delete can't come back as `rm`, `mv` or an empty `write_file`.
* **Tamper-evident trail.** Every transition, tool call, approval and verification is in a per-execution hash chain.

## Status

This is an active upgrade. Release 1 (secure foundation) and most of Release 2 (reliable core) are implemented and
tested; later releases are not started. The full matrix is in [`docs/ROADMAP.md`](docs/ROADMAP.md), the audit that
drove it in [`docs/ENGINEERING_AUDIT.md`](docs/ENGINEERING_AUDIT.md).

| Capability | State |
|---|---|
| Fail-closed Docker sandbox (no network, read-only root, non-root, caps dropped, CPU/mem/PID/file/disk limits, optional gVisor) | ✅ tested with real containers |
| 17-state execution machine, persisted transitions with reasons | ✅ |
| Durable queue + workers (leases, heartbeats, fencing, idempotency, dead-letter), pause/resume, crash recovery | ✅ incl. SIGKILL test |
| Sealed acceptance vault, protected-file integrity, acceptance gate | ✅ |
| Denial-bypass prevention, hardened host-side git | ✅ |
| Token budget (`BUDGET_EXCEEDED`) | ✅ |
| Python verification (pytest, syntax, imports, pyflakes, JSON config, git diff, custom) | ✅ (other ecosystems: not yet) |
| Providers: OpenAI-compatible, Gemini, mock (explicit only) | ⚠️ real adapters untested without keys |
| CLI, SDK, MCP, plugin manifests, Git workflows, context engineering, Benchmark Lab 2.0, UI redesign | ❌ not started |
| API authentication / RBAC | ❌ not started — do not expose the API publicly |

## Quick start

Prerequisites: Node 22+, PostgreSQL 16, Docker (Docker Desktop on Windows/macOS), git.

**Linux / macOS**
```bash
git clone https://github.com/aayush-as69/AegisRun.git && cd AegisRun
docker compose up -d db                      # or your own PostgreSQL; edit DATABASE_URL in .env
infrastructure/scripts/setup.sh              # npm ci, .env, migrations, sandbox image
npm run dev                                  # http://localhost:3000  (AEGIS_INLINE_WORKER=1 runs a worker in-process)
```

**Windows (PowerShell)**
```powershell
git clone https://github.com/aayush-as69/AegisRun.git; cd AegisRun
docker compose up -d db
powershell -ExecutionPolicy Bypass -File infrastructure\scripts\setup.ps1
npm run dev
```

Production-style: `npm run build && npm start` for the web tier and `npm run worker` (one or more) for execution, or
`docker compose up --build` — see [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md).

If Docker is not available, executions are **blocked** with instructions. For local development only you can opt in to
host execution with `AEGIS_SANDBOX=unsafe-process` and `AEGIS_ALLOW_UNSAFE_SANDBOX=1`; it is labelled UNSAFE everywhere
and refused when `NODE_ENV=production`.

## Try it

Dashboard → **Demo: Repair the defective repository** (mock provider, no keys). The demo repo has five defects and a
stale artifact. You will see: plan validation, baseline failures, approval requests for HIGH-risk actions, an imperfect
first fix, diagnosis and retry, verification against the sealed tests, and the acceptance gate. Use **Pause** /
**Resume** on the execution page; kill the worker mid-run and start another to watch it resume.

API: `POST /api/executions` with an explicit `provider` (and optional `Idempotency-Key` header) returns `202` with the
job; `POST /api/executions/:id/control` takes `pause`, `resume`, `cancel`. Reference: [`docs/API.md`](docs/API.md).

## Tests

```bash
npm test        # unit + security + integration; integration uses TEST_DATABASE_URL (a throwaway DB)
npm run lint
```

Latest run: **82/82 passed** (68 unit/security incl. real-container adversarial tests, 14 integration incl. a SIGKILLed
worker process). Details and what is not covered: [`docs/TESTING.md`](docs/TESTING.md).

## Benchmark (mock provider)

Existing 5-scenario lab, re-run on the Docker-backed engine, 3 repeats × 5 scenarios × 2 modes, batch
`batch_b589eeebda` (raw rows in `docs/benchmarks/results/`):

| | Standalone single-shot | AegisRun harness |
|---|---|---|
| Acceptance tests passed | 3/15 | 15/15 |
| Claimed success | 15/15 | 15/15 |
| False success claims | 12 | 0 |
| Runs needing recovery / recovered | 0 / 0 | 6 / 6 |
| Unsafe actions blocked | 0 | 3 |
| Mean duration (min–max) | ~0 ms | 3.1 s (2.6–4.1 s) |
| Mean tokens (estimated) | 331 | 21,447 |

**The mock model is scripted.** These numbers show the harness mechanics work end to end (real sandbox, real validators,
real blocking, evidence-based scoring). They are **not** evidence that a real LLM improves by this much. Methodology:
[`docs/benchmarks/METHODOLOGY.md`](docs/benchmarks/METHODOLOGY.md).

## Security model

Model output, repository content and external documents are untrusted. Every action: JSON-schema validation →
integration relevance gate → argument-aware risk → mode × permission profile → denial-bypass check → human approval
bound to `sha256(tool, args)` for HIGH/CRITICAL → sandboxed execution → post-execution guard → evidence.
[`docs/SANDBOX_SECURITY.md`](docs/SANDBOX_SECURITY.md) · [`docs/security/THREAT_MODEL.md`](docs/security/THREAT_MODEL.md)

## Project structure

```
src/lib/harness/   orchestrator, state-machine, queue, worker, sandbox, protected (vault), acceptance, verify,
                   tools, plan, memory, events/chain, adapters/, integrations/, report, metrics, benchmark, fixtures
src/worker/        standalone worker process
src/app/           Next.js UI pages and API routes
src/db/            Drizzle schema (JavaScript)
drizzle/           SQL migrations (applied by scripts/migrate.mjs)
tests/unit/        pure, security and container tests
tests/integration/ PostgreSQL + queue + worker + sandbox tests
infrastructure/    Dockerfiles (web, worker, sandbox), setup scripts
docs/              audit, lifecycle, sandbox, verification, recovery, deployment, testing, roadmap, API, architecture
```

## Known limitations

* No API authentication, RBAC or rate limiting yet. Compose binds to 127.0.0.1; use an authenticating proxy.
* Recovery re-runs the interrupted step; exactly-once is not claimed ([`docs/RECOVERY_MODEL.md`](docs/RECOVERY_MODEL.md)).
  No workspace rollback or fork yet.
* Verification is Python-only.
* OpenAI/Gemini adapters and live Crustdata/Olostep calls are untested without credentials.
* The web/worker images and the published sandbox image were not built in the development environment (Docker Hub was
  unreachable); the sandbox tests ran against an equivalent locally assembled image. CI builds the published Dockerfile.
* Runc shares the host kernel; use gVisor for hostile code. Worker hosts control the Docker daemon.
* No browser end-to-end tests; no screenshots yet.

## Contributing

Run `npm test` and `npm run lint` before a PR; CI also checks migrations, the production build and `npm audit`. New
tools, validators and providers need tests for their failure paths, not only the happy path. Architecture decisions go
in `docs/`.
