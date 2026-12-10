# AegisRun threat model

**Assets:** host filesystem, secrets (API keys, DB URL), workspace integrity, test oracle, audit record, external accounts/credits.
**Adversaries:** a misbehaving or prompt-injected model; malicious content in scraped pages/API fields; malicious repository code; a careless operator.
**Principle:** the model is untrusted. It can only *propose*; the harness validates, authorizes, executes and verifies.

| # | Threat | Control | Test |
|---|---|---|---|
| 1 | Path traversal / absolute paths / symlink escape | `resolveInWorkspace`: rejects absolute, `..`, NUL, `~`, drive paths, symlink escapes; workspace must be under `.aegis/runs` | `security.test.mjs` path tests |
| 2 | Access to `.git`, `.env`, keys | Protected path rules in the resolver | secret/.git test |
| 3 | Shell injection | No shell is ever used; commands are tokenized, metacharacters rejected, allowlisted executables, path args confined | shell injection test |
| 4 | Dangerous commands (`rm -rf /`, curl, sudo, bash …) | Denylist + allowlist; destructive commands are HIGH and need approval; `/`, `.`, `*` targets refused | dangerous command tests |
| 5 | Secret leakage to model/logs | Scrubbed child env (no inherited secrets); regex + exact-value redaction on tool output, events, logs, audit export; settings API returns only "configured" booleans | redaction + env tests |
| 6 | Malicious tool arguments / forged approval | JSON-schema validation, `additionalProperties:false`, length limits; approval can only come from the approval API | schema test |
| 7 | Unauthorized network | Network off by default (Docker `--network none` / netns); external APIs are separate `net:external` permission **and** HIGH-risk approval; Crustdata/Olostep gated by task classification | network + policy tests |
| 8 | Approval bypass | Decisions are bound to `sha256(tool+args)`; modified action ⇒ new approval; decisions immutable; model text is never parsed as approval | approval hash test |
| 9 | Prompt injection via scraped pages | Scanner + line neutralization + `<untrusted_external_content>` wrapping; content is data only; tool calls still pass schema + policy | injection test |
| 10 | Audit tampering | Per-execution SHA-256 hash chain; `verifyChain` detects modification, deletion, reordering; integrity shown in UI/export/report | chain test |
| 11 | Retry exhaustion / infinite loops | Retry limit, per-step action cap, consecutive-failure cap, identical-failure signature stop, exponential backoff, no retry for permission denials | signature test + demo |
| 12 | Resource exhaustion | Per-tool timeouts, kill of the whole process group, output cap that kills the process, `prlimit` (address space, CPU, file size, fds) / Docker memory-cpu-pids | sandbox limits test |
| 13 | Test-oracle tampering ("make tests pass by editing tests") | Writes to `tests/`, `test_*.py`, `conftest.py` denied; `git_diff` verifier fails if protected files changed; benchmark acceptance tests are hidden | policy test |

## Known limitations (honest)

* **Without Docker**, the fallback backend is a *process* sandbox: network is cut by a Linux network namespace and resources by rlimits, but a malicious
  Python script can still **read files the OS user can read** (no filesystem isolation) and shares the kernel. Use the Docker backend for untrusted code.
  On Windows/macOS without Docker only tool-policy confinement is applied (reported as DEGRADED).
* `git_status`/`git_diff` run host-side with fixed argv (read-only subcommands).
* Pattern-based injection detection is a mitigation, not a proof; the real defence is that external text can never directly trigger execution.
* Redaction is pattern-based; unusual secret formats may slip through.
* The in-process orchestrator runs in the Next.js server process; checkpoints allow resume after restart, but a crash mid-tool-call re-runs that step.
* The mock provider is deterministic and scripted; mock benchmark numbers are not evidence of real-LLM performance.
* CRITICAL-risk tools (deployments, destructive DB ops) are modelled in policy but no such tool is exposed.
