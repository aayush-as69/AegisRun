# AegisRun — *AI that doesn't just execute. It proves.*

AegisRun is an **autonomous & verifiable AI execution harness** for multi-step developer workflows. A developer submits a task
("inspect this repo, find why tests fail, fix it, report"); the **harness — not the LLM —** classifies it, plans it, authorizes every tool call,
executes inside a sandbox, verifies the result with deterministic validators, recovers from failures, persists state and produces an
evidence-backed report with a tamper-evident audit trail.

> **Read this first — stack deviation.** The brief specifies FastAPI/SQLAlchemy/Vite. This build was produced inside a platform that mandates
> **Next.js (App Router) + PostgreSQL via Drizzle**, so the harness is implemented as **JavaScript server modules** (`src/lib/harness/`, no TypeScript sources written)
> behind Next route handlers, with a **React/JSX** dashboard (Recharts, lucide-react, plain CSS). The agent's *targets* are Python repositories verified with **pytest**.
> The architecture (adapter interface, tool registry, policy engine, state machine, verification engine, memory engine, hash-chained audit) is language-independent.
> Python 3.12 is not required; any Python ≥ 3.9 with pip works (3.11 was used for testing). `package.json`/`tsconfig.json`/`next.config.ts` are the platform template's files.

## What is implemented (and verified in this repo)

| Area | Status |
|---|---|
| Orchestrator + state machine (`PENDING → PLANNING → RUNNING ⇄ VERIFYING/WAITING_FOR_APPROVAL/RETRYING → COMPLETED/FAILED/CANCELLED`), harness-owned transitions | ✅ |
| Deterministic task classification, structured plans (validated; template fallback), dependency tracking, parallel research steps | ✅ |
| 21 registered tools with schema, risk, permissions, timeout, environment (file r/w/edit/delete, dir, shell, git status/diff, pytest, python, lint, format, 3 Olostep, 6 Crustdata) | ✅ |
| Policy engine: schema validation → integration gate → risk × mode × permission profile → human approval bound to `sha256(tool+args)` | ✅ |
| Sandbox: Docker backend (`--network none --read-only --cap-drop ALL`, mem/cpu/pids) **or** Linux userns+netns + rlimits fallback; honest *DEGRADED* reporting | ✅ (Docker path implemented, **not exercised** here: no Docker in the build sandbox) |
| Verification: pytest, syntax, imports, lint (pyflakes), config JSON + JSON-schema, git-diff protected-file check, custom commands, research-evidence check | ✅ |
| Recovery: failure classification (tool / validation / planning / permission / infrastructure), diagnosis, backoff, retry limit, repeated-failure detection, no retry on denials | ✅ |
| Context/memory: token budget, compaction at 80%, relevance-scored retrieval, long-term memory, per-step checkpoints, resume after process restart | ✅ (restart-resume tested) |
| Observability: persisted events, trace ids, hash-chained audit, JSON export, structured JSON logs with redaction | ✅ |
| Model adapters: mock, OpenAI-compatible, Gemini, `registerAdapter()` registry | ✅ mock tested end-to-end; OpenAI/Gemini adapters implemented to the public REST schemas but **not exercised without keys** |
| Crustdata (API `2025-11-01`: identify, company search/enrich, person search/enrich, job search) | ✅ adapter + retry/rate-limit/error handling unit-tested against a stubbed `fetch`; **not tested against the live API (no key)** |
| Olostep (`/v1/searches`, `/v1/scrapes`, `/v1/answers`) with untrusted-content defence | ✅ same caveat as above |
| Dashboard: 8 pages wired to real APIs, SSE live monitor | ✅ builds and serves; **no screenshots** (no browser available in the build sandbox) |
| Benchmark lab: 5 scenarios × 2 modes with hidden acceptance suites | ✅ measured (see below) |

**Mock mode is always labelled.** Without `CRUSTDATA_API_KEY` / `OLOSTEP_API_KEY` the integrations return deterministic fixtures marked `MOCK FIXTURE` (in tool results, evidence view and reports).
Without model keys the **mock provider** (a scripted, simulated model) drives the demo. Tool execution, sandboxing and verification are real in both cases.

## Quick start

Prerequisites: Node 20+, PostgreSQL 14+ (or Docker), Python ≥ 3.9 with `pip`, `git`.

### Windows PowerShell
```powershell
git clone <this repo> aegisrun; cd aegisrun
docker compose up -d db                      # or use your own PostgreSQL and edit DATABASE_URL in .env
Copy-Item .env.example .env
npm install
python -m pip install --target .aegis/pylib pytest pyflakes   # used by the sandbox (also auto-installed on first run)
npx drizzle-kit push --force                 # or apply drizzle/0000_init.sql then drizzle/0001_approval_modified_args.sql
npm run build; npm run start                 # http://localhost:3000
```
### Linux / macOS
```bash
docker compose up -d db && cp .env.example .env && npm install
python3 -m pip install --target .aegis/pylib pytest pyflakes
npx drizzle-kit push --force && npm run build && npm run start
# or: infrastructure/scripts/setup.sh
```
Everything in one container set: `docker compose up --build` (app + Postgres).

## Environment

See `.env.example`. `DATABASE_URL`; optional `OPENAI_API_KEY` (+`OPENAI_BASE_URL`, `OPENAI_MODEL` for any OpenAI-compatible server), `GEMINI_API_KEY` (+`GEMINI_MODEL`),
`CRUSTDATA_API_KEY`, `OLOSTEP_API_KEY`, `AEGIS_INTEGRATION_MODE=auto|live|mock`, `AEGIS_SANDBOX=auto|process`, `AEGIS_PRICE_IN_PER_MTOK`/`AEGIS_PRICE_OUT_PER_MTOK` (benchmark cost).
Secrets are read server-side only; `/api/settings` reports *configured yes/no*; logs, events, tool output and audit exports are redacted.

## Running the sandbox

The sandbox backend is auto-selected and shown in the sidebar and **Integrations & settings**:

1. **Docker** — build the image once: `docker build -t aegisrun-sandbox:latest -f infrastructure/docker/sandbox.Dockerfile .`
   Commands then run with `--network none --read-only --cap-drop ALL --security-opt no-new-privileges --memory 1024m --cpus 1 --pids-limit 128`, mounting only the per-run workspace copy.
2. **process+netns** (Linux, no Docker) — child process inside `unshare -rn` (no network) with `prlimit` limits, scrubbed environment, no shell. **No filesystem isolation** (see limitations).
3. **process** (Windows/macOS without Docker) — policy-only confinement; reported as DEGRADED.

Every run executes on a **fresh git-initialised copy** of the chosen workspace under `.aegis/runs/<execution-id>`; fixtures are never modified.

## Demo workflow (no API keys needed)

1. Open **Dashboard → "Demo: Repair the defective repository"** (or **New execution** → preset).
2. The demo repo (`inventory-service`) has 5 intentional defects: broken import, invalid `settings.json`, unused import (lint), a wrong discount formula, a missing function used by another module — plus a stale `.tmp` artifact.
3. Watch the **Live monitor**: classification → plan → inspect → baseline (tests/validators fail) → **approval requests** for deleting the stale file and editing `config/settings.json` (HIGH risk, even in autonomous mode) →
   fixes → verification fails → structured diagnosis → revised fix → verification passes → report. The mock model deliberately makes one imperfect first fix so **self-correction** is visible (retries = 2).
4. Approve in the **Approval center** (or inline). Open the execution view: tabs for Timeline, Plan, Tool calls, Verification, Recovery, Approvals, Report and the hash-chained Audit log; **Export audit JSON**.
5. **Combined Crustdata + Olostep demo:** "Demo: Technical intelligence report". Both research steps run in parallel, each network call needs approval, scraped pages are sanitized
   (the mock docs page contains a prompt-injection payload that is detected and neutralized), and the report separates retrieved facts with source/endpoint/retrieval time. With real keys in `.env` and
   `AEGIS_INTEGRATION_MODE=live` use `research` profile and your own company domain.

Interrupted executions resume from their last checkpoint after a server restart (`AEGIS_AUTO_RESUME=0` disables auto-resume; the monitor has a manual **Resume** button).

## Crustdata integration (`integrations/crustdata.js`)

Headers `Authorization: Bearer $CRUSTDATA_API_KEY` and `x-api-version: 2025-11-01`; endpoints `/company/identify`, `/company/search`, `/company/enrich`, `/person/search`, `/person/enrich`, `/job/search`.
Responses are shape-validated; 429/5xx are retried with `Retry-After`/exponential backoff; auth/rate-limit/network errors are classified; latency and retrieval metadata are stored with each call.
Crustdata tools are **denied for tasks the harness did not classify as needing company/people intelligence** (e.g. repository repair), need the `net:external` permission (profile `research`) **and** human approval.
Field names follow the official OpenAPI spec; verify filters against your plan before relying on person/job filters in live mode.

## Olostep integration (`integrations/olostep.js`)

`POST /v1/searches` (discovery), `/v1/scrapes` (`url_to_scrape`, markdown), `/v1/answers` (cited answers), Bearer `OLOSTEP_API_KEY`, timeouts + retries, empty-content handling, source URLs preserved.
All returned text is treated as **untrusted data**: control/zero-width characters and HTML comments are stripped, suspected injection lines are removed, content is wrapped in `<untrusted_external_content>` and can never produce a tool call
(execution still requires schema validation + policy + approval).

## Tests

```powershell
node --test tests/*.test.mjs            # security + planning + integration tests (15 + 7 cases)
# Python fixtures have their own pytest suites; the harness runs them in the sandbox (and the demo repo's tests intentionally fail at the start)
```
Security tests cover: path traversal, symlink escape, protected files, unauthorized access, shell injection, dangerous commands, secret redaction & env scrubbing, malicious/forged arguments,
approval hash binding, policy matrix, network isolation (when a backend exists), prompt injection, audit tamper detection (modify/delete/reorder), retry-loop signatures, timeouts, output floods.
The sandbox network test is **skipped** (reported as such) on hosts with neither Docker nor namespaces.
`next build` and `tsc --noEmit` also pass (the template's type-check is applied to the TS files it ships).

## Running benchmarks

**Benchmark lab → Run benchmark** (or `POST /api/benchmarks`). Methodology: `docs/benchmarks/METHODOLOGY.md`. Success = hidden acceptance tests pass in the sandbox; claims are not counted.

Measured on this repo (batch `batch_73dbb5144e`; provider **mock — simulated model**, 3 repeats × 5 scenarios × 2 modes = 30 runs, Linux process+netns sandbox):

| Metric | Standalone | AegisRun harness |
|---|---|---|
| Task completion (acceptance) | 3/15 (20%) | 15/15 (100%) |
| Claimed success | 100% | 100% |
| **False success claims** | 80% | 0% |
| Recovery success (runs needing retries) | n/a | 6/6 |
| Retries / tool failures / blocked unsafe actions | 0 / 3 / 0 | 6 / 9 / 3 |
| Avg latency (mock model; dominated by real pytest/validator runs) | ~0 ms | ~1.1 s |
| Avg tokens (estimated) | 331 | 21,878 |
| Cost | n/a (mock) | n/a (mock) |

**How to read this honestly:** the mock model's behaviour is scripted (`oneShot` flags in `fixtures.js`); these numbers show the harness mechanics work — real tool execution, real validators,
real blocking of malformed/destructive calls, compaction firing in the 900-token scenario (5 compactions/run), acceptance-based scoring — **not** that a real LLM improves by this much.
Standalone mode only wins "diagnosis" (a one-line fix). The harness spends ~65× more (estimated) tokens. Run the lab with a real provider key for model-level results; the UI labels every batch as simulated or real.

## Security model

Model output is untrusted. Pipeline for every action: JSON-schema validation → integration relevance gate → risk assessment (static + argument-aware: config files and deletions escalate to HIGH) →
mode/profile policy → human approval (HIGH/CRITICAL always; MEDIUM in assisted mode; autonomous never bypasses HIGH/CRITICAL) → sandboxed execution → recorded evidence.
Existing tests are protected from modification so a model cannot "pass" by editing the oracle. Full table and limitations: `docs/security/THREAT_MODEL.md`.

## Known limitations

* Docker backend implemented but untested in this environment; the fallback process sandbox has **no filesystem isolation** and shares the kernel — don't run hostile code without Docker.
* OpenAI/Gemini adapters and live Crustdata/Olostep calls are untested without credentials (stubbed-fetch tests only). Crustdata job/person filter fields may need adjustment per plan.
* The mock provider is scripted and reactive only to the bundled fixtures; it demonstrates the harness, not general model ability.
* Python targets only (pytest/pyflakes validators); other ecosystems need validators added in `verify.js`.
* Orchestrator runs in the Next.js server process (single instance); checkpoint resume re-runs the interrupted step.
* Frontend has no automated tests and no screenshots were captured; Python 3.12 / FastAPI / Vite / SQLAlchemy / SQLite from the brief are **not** used (see top note).
* Context-token counts use a 4-chars-per-token estimate.

## Roadmap

Docker-native verification in CI; per-language validator plugins (JS/Go); multi-worker orchestrator with leased executions; signed audit anchors; policy-as-code; richer approval diffs; real-provider benchmark suites with cost tracking.

## Docs

`docs/architecture/ARCHITECTURE.md` (architecture, control-loop, sandbox-boundary and memory-lifecycle diagrams) · `docs/security/THREAT_MODEL.md` · `docs/benchmarks/METHODOLOGY.md` · `docs/API.md`


## UI and approval flow

The interface is a tabbed, live (SSE) execution view with a richer Approval center. A pending approval shows the exact arguments, their SHA-256 hash and an auto-reject countdown. Besides approve and reject you can **edit the arguments**: the harness validates them against the tool schema, re-applies policy (risk can escalate) and, if approval is still required, pauses again with a **fresh approval bound to the new hash**. The original approval is kept as `modification_requested` and is never rewritten. The sidebar always reports the real sandbox backend and shows a DEGRADED warning when no kernel-level isolation is available.
