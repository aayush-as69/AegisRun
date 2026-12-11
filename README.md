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

This is an active upgrade. Releases 1–2 (secure foundation, reliable core), the provider layer, API security, and the
SDK/CLI are implemented and tested; Git workflows, MCP/plugins, context engineering, Benchmark Lab 2.0 and the UI
redesign are not started. The full matrix is in [`docs/ROADMAP.md`](docs/ROADMAP.md), the audit that
drove it in [`docs/ENGINEERING_AUDIT.md`](docs/ENGINEERING_AUDIT.md).

| Capability | State |
|---|---|
| Fail-closed Docker sandbox (no network, read-only root, non-root, caps dropped, CPU/mem/PID/file/disk limits, optional gVisor) | ✅ tested with real containers |
| 17-state execution machine, persisted transitions with reasons | ✅ |
| Durable queue + workers (leases, heartbeats, fencing, idempotency, dead-letter), pause/resume, crash recovery | ✅ incl. SIGKILL test |
| Sealed acceptance vault, protected-file integrity, acceptance gate | ✅ |
| Denial-bypass prevention, hardened host-side git | ✅ |
| Token budget (`BUDGET_EXCEEDED`) | ✅ |
| Workspace snapshot per checkpoint, rollback (paused runs), fork from any checkpoint | ✅ |
| API auth: hashed tokens, 4 roles, workspace scoping, ownership, rate limits | ✅ |
| Providers: OpenAI, Anthropic, Gemini, OpenRouter, Ollama, custom; routing, retries, circuit breakers, explicit fallbacks, cost from configured prices | ✅ contract-tested; ⚠️ not tested live (no keys) |
| JavaScript SDK (local + remote), CLI, `aegisrun.yaml`, local repo import | ✅ |
| Verification: Python, Node (npm scripts), Go run for real; Rust/Java/C wired but toolchains not in the image; tests, runner configs and `package.json` scripts sealed | ✅ / ⚠️ |
| Git workflows: diff viewer, patch export, apply verified changes to your repo on a branch (never pushes), PR body, GitHub import | ✅ |
| Versioned tool manifests, plugins, MCP servers (sandboxed, allowlisted, credential-isolated, injection-filtered) | ✅ |
| Context engineering, Benchmark Lab 2.0, UI redesign | ❌ not started |

## Quick start

Prerequisites: Node 22+, PostgreSQL 16, Docker (Docker Desktop on Windows/macOS), git.

**Linux / macOS**
```bash
git clone https://github.com/aayush-as69/AegisRun.git && cd AegisRun
docker compose up -d db                      # or your own PostgreSQL; edit DATABASE_URL in .env
infrastructure/scripts/setup.sh              # npm ci, .env, migrations, sandbox image, first admin token (printed once)
npm run dev                                  # http://localhost:3000 → sign in with the token
```

**Windows (PowerShell)**
```powershell
git clone https://github.com/aayush-as69/AegisRun.git; cd AegisRun
docker compose up -d db
powershell -ExecutionPolicy Bypass -File infrastructure\scripts\setup.ps1
npm run dev
```

**From the command line, no server needed**
```bash
npm run aegisrun -- run --task "Fix the failing tests" --workspace ./my-python-repo --provider openai --policy restricted
```
The directory is copied (never modified), run in the sandbox, verified against its own sealed tests, and the exit code
is 0 only if the acceptance gate passed. See [`docs/CLI_GUIDE.md`](docs/CLI_GUIDE.md) and [`docs/SDK_GUIDE.md`](docs/SDK_GUIDE.md).

```js
import { AegisRun } from "aegisrun";
const harness = new AegisRun({ provider: "openai", policy: "restricted" });
const run = await harness.run({ task: "Diagnose and repair the failing tests", workspace: "./repository",
                                verification: { required: ["pytest"] }, onApproval: (a) => "approve" });
console.log(run.status, run.acceptance);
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

API: every route except `/api/health` needs a token (`Authorization: Bearer aeg_…` or the session cookie from
`/login`). `POST /api/executions` with an explicit `provider` (and optional `Idempotency-Key` header) returns `202`;
`POST /api/executions/:id/control` takes `pause`, `resume`, `cancel`, `rollback`; `POST /api/executions/:id/fork`
continues from a checkpoint. Reference: [`docs/API.md`](docs/API.md).

## Tests

```bash
npm test        # unit + security + integration; integration uses TEST_DATABASE_URL (a throwaway DB)
npm run lint
```

Latest run: **130/130 passed** (96 unit/security incl. real-container adversarial tests and provider contract tests,
34 integration incl. a SIGKILLed worker process, auth, SDK/CLI, rollback and fork). Details and what is not covered: [`docs/TESTING.md`](docs/TESTING.md).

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
src/sdk/           JavaScript SDK and aegisrun.yaml config
bin/aegisrun.js    CLI
docs/              audit, lifecycle, sandbox, verification, recovery, deployment, testing, roadmap, API, CLI, SDK,
                   model adapters, architecture
```

## Known limitations

* No SSO/OIDC (API tokens only). Rate limiting keys unauthenticated clients by `X-Forwarded-For`, so run behind a proxy
  that sets it.
* Recovery re-runs the interrupted step; exactly-once is not claimed ([`docs/RECOVERY_MODEL.md`](docs/RECOVERY_MODEL.md)).
* Rust, Java and C/C++ validators exist but their toolchains are not in the published sandbox image; such checks report
  "could not run" and the run cannot complete until you add them in a derived image.
* Provider adapters and Crustdata/Olostep are tested against recorded request/response shapes, not live services.
* The web/worker images and the published sandbox image were not built in the development environment (Docker Hub was
  unreachable); the sandbox tests ran against an equivalent locally assembled image. CI builds the published Dockerfile.
* Runc shares the host kernel; use gVisor for hostile code. Worker hosts control the Docker daemon.
* No browser end-to-end tests; no screenshots yet.

## Contributing

Run `npm test` and `npm run lint` before a PR; CI also checks migrations, the production build and `npm audit`. New
tools, validators and providers need tests for their failure paths, not only the happy path. Architecture decisions go
in `docs/`.
