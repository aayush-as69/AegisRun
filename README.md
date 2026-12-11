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

This is an active upgrade. Releases 1–2 (secure foundation, reliable core), the provider layer, API security, the
SDK/CLI, multi-ecosystem verification, Git workflows, tool plugins/MCP and most of Benchmark Lab 2.0 are implemented
and tested, as are the Command Center, Security Center and Context Inspector; context engineering, the Audit Explorer and
Workflow Studio are not started. The full matrix is in [`docs/ROADMAP.md`](docs/ROADMAP.md), the audit that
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
| Providers: OpenAI, Anthropic, Gemini, OpenRouter, Ollama, custom; routing, retries, circuit breakers, explicit fallbacks, cost from configured prices | ✅ contract-tested; custom (OpenAI-compatible) tested live against Groq; others not tested live |
| JavaScript SDK (local + remote), CLI, `aegisrun.yaml`, local repo import | ✅ |
| Verification: Python, Node (npm scripts), Go run for real; Rust/Java/C wired but toolchains not in the image; tests, runner configs and `package.json` scripts sealed | ✅ / ⚠️ |
| Git workflows: diff viewer, patch export, apply verified changes to your repo on a branch (never pushes), PR body, GitHub import | ✅ |
| Versioned tool manifests, plugins, MCP servers (sandboxed, allowlisted, credential-isolated, injection-filtered) | ✅ |
| Benchmark Lab: 5 modes incl. a basic tool-calling agent and ablations, 7 scenarios, repeated trials, confidence intervals, paired tests, reproducible JSON/Markdown reports | ✅ with the mock provider; ⚠️ no real-provider batch run yet |
| UI: Command Center, Security Center, per-call Context Inspector, Ctrl/⌘+K palette; Playwright end-to-end tests against a real server, worker and sandbox | ✅ |
| Context engineering: step-scoped compact tool lists, full schema only for the chosen tool, no duplicated context; `search_code` / `find_symbol` | ✅ −60% context tokens per call on the benchmark scenarios, same outcomes ([details](docs/CONTEXT_ENGINEERING.md)); ⚠️ not yet evaluated with a real model |
| Audit Explorer, Workflow Studio | ❌ not started |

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

Latest full run: **190/191** — 140/140 unit/security, 46/46 integration (incl. a SIGKILLed worker process, auth,
SDK/CLI, rollback, fork, MCP and every benchmark mode), 4/5 browser; the one failure exposed a command-palette bug that
is now fixed, after which the browser suite passed 25/25. Details: [`docs/TESTING.md`](docs/TESTING.md).

## Benchmark (mock provider — simulated)

Batch `batch_df7478dbde` at commit `8900821` (clean tree): 7 scenarios × 5 modes × 3 trials = 105 runs. A run passes
only if a hidden acceptance suite passes afterwards in the sandbox. Full report and every raw row:
[`docs/benchmarks/results/batch_df7478dbde.md`](docs/benchmarks/results/batch_df7478dbde.md) /
[`.json`](docs/benchmarks/results/batch_df7478dbde.json).

| Mode | Hidden tests passed | False success claims | Retries | Mean duration |
|---|---|---|---|---|
| Single-shot model | 6/21 | 15 | 0 | ~0 ms |
| Basic tool-calling agent (same loop, no harness verification or recovery) | 12/21 | 9 | 0 | 0.8 s |
| **AegisRun harness** | **18/21** | **3** | 6 | 2.9 s |
| Harness without verification | 12/21 | 9 | 0 | 0.8 s |
| Harness without recovery | 12/21 | 3 | 6 | 2.6 s |

What this shows: in these fixtures, verification is what turns false claims into honest failures, and recovery is
what turns honest failures into passes; either alone is not enough. All 3 of the harness's failures are the `spec_gap`
scenario, built so that the visible tests are weaker than the hidden ones: **the harness claims success there too**,
because verification is only as strong as the repository's own tests.

What it does not show: anything about a real LLM. **The mock model is scripted** and knows each fixture's repair, so
trials are identical copies; the confidence intervals and p-values in the report overstate certainty for that reason.
Real-model pilots on Groq (`gpt-oss-20b`, `gpt-oss-120b`) and Gemini (`gemini-3-flash-preview`), limited by
free-tier quotas, completed harness runs and exposed nine issues, now fixed:
[`docs/benchmarks/REAL_MODEL_PILOT.md`](docs/benchmarks/REAL_MODEL_PILOT.md). A full real-model batch has not been
run. Methodology:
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
