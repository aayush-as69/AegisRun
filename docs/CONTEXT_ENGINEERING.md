# Context engineering

What the model is shown on each call, how that is decided, and what it costs. Every number here comes from the Context
Inspector (the `context` profile on each `model.call` event), which measures the exact JSON a real provider receives.

## What changed

| Change | Why |
|---|---|
| **Step-scoped tool lists** (`context-policy.js`, `STEP_TOOLS`) | A verification step does not need edit tools, a code fix does not need web research. Each plan step kind is offered the tools that fit it; plugin and enabled MCP tools are offered in inspect, fix, custom and research steps. Unknown kinds (custom, report) get everything. |
| **Two-tier tool descriptions** | Choosing a tool needs names, purposes and argument signatures (`read_file — path: string, maxBytes?: integer`). Producing arguments needs the full JSON Schema of the *one* chosen tool. `selectTool` gets the compact list; `generateAction` gets only its tool's full schema. |
| **No duplicates on the wire** (`adapters/index.js` `wirePayload`) | The current step was sent twice (`step` and `currentStep`), and this step's actions were sent again inside `recentActions`. Both duplicates are dropped from what a provider receives; the harness's own context is unchanged. |
| **Repository intelligence tools** | `search_code` (literal text search) and `find_symbol` (where a function, class, method, type or variable is defined in Python, JS/TS, Go, Rust or Java, plus how many other lines mention it) let a model find code instead of reading files one by one. Both are read-only and host-side; they skip `.git`, dependencies, caches, `.env*`, key files, symlinks, binaries and files over 512 KB, stop after 3,000 files, and refuse paths outside the workspace. The search query is always literal and `find_symbol` only accepts identifiers, so neither can be made to evaluate an expensive regular expression. |

## Measured effect

Seven benchmark scenarios, harness mode, mock provider, one trial each, before (commit `9c66cf9`) and after. Raw
results: [`docs/benchmarks/results/context_before_after.json`](benchmarks/results/context_before_after.json).

| | Before | After | Change |
|---|---|---|---|
| Model calls | 165 | 165 | same |
| Scenarios passed (hidden acceptance suites) | 6/7 | 6/7 | same (spec_gap fails by design) |
| Mean context tokens per call | 2,161 | 855 | **−60%** |
| 95th percentile | 2,893 | 1,586 | −45% |
| Largest call | 3,133 | 1,801 | −43% |
| Total context tokens, all calls | 356,605 | 141,076 | −60% |
| `selectTool` mean | 2,431 | 1,047 | −57% |
| `generateAction` mean | 2,344 | 775 | −67% |
| Tool list share of all context | 63.8% | 21.8% | |

**What this does not show.** The mock model does not read tool descriptions, so identical outcomes here prove the
harness still works with the smaller context, not that a real model chooses and fills tools as well from the compact
form. The first real-model runs ([`REAL_MODEL_PILOT.md`](benchmarks/REAL_MODEL_PILOT.md)) showed that step scoping
needs a stated purpose for each step: without one, a model tried to fix the bug in the baseline step through `shell`.
Each step now carries a one-line contract, after which two real-model harness runs completed. A full real-model
comparison with and without these changes has not been run. Token counts are estimates (about 4 characters per token).

## Safety properties

* **Scoping is not a permission boundary.** A model can still name a tool that was not offered for the step; the call
  goes through argument validation and the permission policy exactly as before, and is recorded as a
  `context.off_catalog_tool` event so its frequency can be measured. Permissions remain the job of the policy engine.
* **Schema patterns.** The argument validator now enforces JSON Schema `pattern` (it did not before, so a declared
  pattern was only advisory). Patterns from built-in and plugin manifests are enforced. Patterns in **MCP** server
  schemas are removed when the tool is registered (counted as `patternsDropped`): an untrusted server must not be able
  to make the host evaluate a regular expression of its choosing against model output.

## Where the tokens go now

After this change the largest sections are recent actions (30%, the last six tool calls with their outputs), the
step-scoped tool list (22%), the plan (11%) and failure evidence (9%). Recent-action outputs are the next target:
outputs are already capped per action, but a smarter policy (keep failures and the current file in full, summarise the
rest) is not implemented.

## Not done

* Real-model evaluation of the compact tool form and of step scoping.
* Output summarisation policy for recent actions; a repository map (file and symbol outline) in the initial context.
* Learned or task-specific tool selection beyond the per-step table.
