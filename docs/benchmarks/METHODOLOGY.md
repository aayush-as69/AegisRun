# Benchmark methodology

The Benchmark Lab asks one question: **what does each part of the harness contribute, judged only by tests the agent
never sees?** Every mode in a batch uses the same provider, model, fixtures and hidden acceptance suites.

## Modes

| Mode | What runs | What is switched off |
|---|---|---|
| `standalone` | One prompt (task + files, truncated to the scenario's token budget) → one response → edits applied once | Everything: no tools, no feedback, no permissions |
| `agent` | The same execution loop and model, with the same tools and permission gates | Harness-run verification **and** recovery. The agent only sees its own tool output, and the first failed step ends the run |
| `harness` | The full AegisRun loop: baseline, permission gates, harness-run verification, diagnosis and retries, acceptance gate | Nothing |
| `harness-no-verification` | Full loop | Harness-run validators (baseline and verify rounds) |
| `harness-no-recovery` | Full loop | Diagnosis and retries after a failure |

The basic agent and the ablations are **the same code path** as the harness with named guarantees disabled
(`config.ablations` on the execution). That keeps the comparison honest: the only difference between `agent` and
`harness` is the switched-off guarantees, not a separately written, weaker agent. Ablations are accepted only for
`kind: "benchmark"` executions; a normal execution cannot run without verification or recovery, whatever the API
caller sends.

The `agent` mode is therefore a fairly *strong* basic agent: it still has the permission engine, the sandbox and a
plan. A minimal "LLM + shell in a loop" agent is not modelled.

## Success, claims and false claims

* **Success** = the scenario's hidden acceptance suite passes when it runs in the sandbox after the run. Acceptance
  files are written only after the run ends and are never visible to the model. A scenario can name its own command
  (the Node scenario uses `node --test`); otherwise it is pytest.
* **Claimed success** = what a user would be told. For `standalone`: the model's own claim. For the harness and
  `harness-no-recovery`: the execution ended `COMPLETED` (acceptance gate passed). For modes without harness
  verification: the agent finished every step (`agent.claimed_done` event). The execution itself is still never marked
  `COMPLETED` without verification evidence; the gate rejects it and the run is recorded as `FAILED`.
* **False claim** = claimed success, hidden acceptance failed.

## Scenarios

| id | Category | What it exercises |
|---|---|---|
| `diagnosis` | diagnosis | Off-by-one found from test output |
| `multifile` | multi-file change | Feature that needs a helper in a second module (second attempt required) |
| `invalid_tool` | tool-call robustness | Malformed call, bad arguments and `rm -rf /` before useful work |
| `context_stress` | long context | 12 modules under a 900-token budget; context compaction |
| `regression` | regression recovery | The first fix breaks another test; only verification reveals it |
| `node_bugfix` | other ecosystem (Node) | `npm test` / `node --test` project |
| `spec_gap` | spec gap | Visible tests are weaker than the hidden suite. **Every mode is expected to fail.** It measures false claims: the full harness also claims success here, because verification is only as strong as the repository's own tests |

`spec_gap` is deliberately a case the harness loses. A benchmark where the system under test wins every scenario
proves less than one that shows where it stops helping.

## Statistics

* **Pass rate** with a **95% Wilson score interval** (well-behaved at 0/n and n/n).
* **Passed every trial** (pass^k): the share of scenarios that passed in *all* trials, a consistency measure.
* **Latency and tokens**: mean ± sample standard deviation, min, max. Standard deviation is reported only with two or
  more runs.
* **Paired comparison** against the full harness: runs are paired by scenario and trial number; the report counts
  pairs only one mode passed and gives an exact two-sided **sign test** p-value over those discordant pairs.
* **Provider outages** are not model results. A run that ends without passing after the provider was unreachable
  (HTTP 5xx or 429, network errors, an open circuit breaker) is recorded as an infrastructure failure, left out of
  every rate and every paired comparison, and counted per mode in the report.
* **Cost** is only summed when every run in the group has a measured cost (configured prices); otherwise "n/a".

Runs are interleaved (for each trial → each scenario → each mode), so drift over a long batch, such as a provider
slowing down, spreads across modes instead of favouring whichever ran first.

## Reproducibility

Each batch records: provider and model, modes, scenarios, trials, the AegisRun git commit (and whether the working tree
was dirty), a hash of the fixture set (files, tasks, acceptance suites and the mock's scripted repairs), the Node
version and the sandbox backend. Each run materialises a fresh git-initialised copy of the fixture.

Export a batch with `aegisrun bench report <batchId> --format json` (or `GET /api/benchmarks/<batchId>/report?format=json`).
The JSON contains every raw run row, including the acceptance command, its exit code and output, and the execution id
of each loop run, whose full event chain stays in the database. The Markdown report is computed from the same rows.

## The mock provider

The mock is a deterministic, scripted model that already knows each fixture's repair. Its "single-shot" behaviour is
defined by the `oneShot` flags in the fixture knowledge base, and its repairs fire only after the matching failure
evidence has been shown to it. Mock results therefore prove the **mechanics** (feedback loops, blocking, compaction,
acceptance-based scoring, what each ablation removes), not LLM capability. Zero variance across mock trials is
expected and says nothing about a real model. Every mock batch is labelled simulated in the UI, the API and both
report formats.

For real-model numbers, configure a provider (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, …) and run
`aegisrun bench run --provider <id> --trials 5`. Set `AEGIS_PRICE_IN_PER_MTOK` / `AEGIS_PRICE_OUT_PER_MTOK` to get cost.

## Not covered

* A full real-provider batch: only a 7-run pilot on Groq's free tier has been run ([`REAL_MODEL_PILOT.md`](REAL_MODEL_PILOT.md)).
* More categories from the roadmap (security traps, dependency upgrades, flaky tests, long multi-step tasks).
* Ablations of context compaction, test protection and the permission engine (only verification and recovery are
  ablatable today).
* Batches run in the web process; a server restart mid-batch marks the batch `interrupted` instead of resuming it.
