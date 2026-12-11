# First real-model runs (Groq and Gemini, December 2026)

The first runs of AegisRun against a real model rather than the scripted mock: Groq's OpenAI-compatible API through the
`custom` provider, models `openai/gpt-oss-120b` and `openai/gpt-oss-20b`, on a free-tier key (8,000 tokens per minute,
200,000 tokens per model per day). Raw run rows: [`results/groq/`](results/groq/) (the Groq organisation id is
redacted).

**This is a pilot, not a benchmark.** Six completed runs and one stopped run on two scenarios, one trial each, limited by the daily
quota. The numbers below say what happened in these runs and nothing about rates.

## Results

| Batch | Model | Scenario | Mode | Hidden acceptance | Tokens | Time | Note |
|---|---|---|---|---|---|---|---|
| `batch_f93ad5d43c` | gpt-oss-120b | diagnosis | single-shot | **pass** | 668 | 1 s | |
| `batch_f93ad5d43c` | gpt-oss-120b | diagnosis | basic agent | **pass** | 94,397 | 10.5 min | mostly rate-limit waits |
| `batch_f93ad5d43c` | gpt-oss-120b | diagnosis | harness | — | 95,844 when stopped | | stuck in the baseline step (finding 3); stopped to save quota, batch recorded as interrupted |
| `batch_f14b6d9911` | gpt-oss-20b | diagnosis | harness | fail | 21,787 | 2.4 min | every model call rejected by Groq (finding 4) |
| `batch_09a79ce423` | gpt-oss-20b | diagnosis | harness | **pass** | 44,904 | 4.9 min | after the finding 3 and 4 fixes; the model's own plan was rejected (finding 5) |
| `batch_3617d8d2cf` | gpt-oss-20b | regression | basic agent | **pass** | 51,670 | 5.8 min | finished on its own claim, without verification; one `black` call blocked |
| `batch_3617d8d2cf` | gpt-oss-20b | regression | harness | **pass** | 40,386 | 4.6 min | the model's own 7-step plan; verified, then COMPLETED |

On these two easy scenarios the real models fixed the bug correctly the first time, so the basic agent passed too. The
harness's advantage in the mock benchmark comes from fixes that need a second attempt after verification; these runs
did not exercise that. They show the harness completing with real models (with fewer tokens than the basic agent on
regression), not that it outperforms one.

## What the real model exposed, and what changed

1. **Node's `fetch` ignores `HTTPS_PROXY`.** Behind a proxy every call failed with `fetch failed` until
   `NODE_USE_ENV_PROXY=1` was set. Now documented in `docs/DEPLOYMENT.md` and `.env.example`.
2. **Rate limits opened the circuit breaker.** Each HTTP 429 counted as a provider failure; after three the breaker
   declared the provider down and stopped retrying, although Groq said how long to wait. Rate-limit responses now wait
   for `Retry-After` and do not count against the breaker while retries remain. A wait longer than
   `AEGIS_PROVIDER_MAX_DELAY_MS` (for example the daily quota) fails at once instead of retrying every minute. Retries
   and the maximum wait are configurable (`AEGIS_PROVIDER_RETRIES`, `AEGIS_PROVIDER_MAX_DELAY_MS`).
3. **Step scoping without step contracts confused the model.** In the baseline step (record the failing state) the
   model ran the tests, then tried to fix the bug at once. Since the context-engineering change, edit tools are not
   offered in that step, so it tried `sed` and `python -c` through `shell`, which the sandbox blocks, over and over.
   Each step now carries a one-line contract ("record the current state ... do not fix anything here; changes are made
   in the later fix step") plus a note that only the listed tools are available in the step. After this change the
   model followed the plan's steps in both later harness runs.
4. **Native tool calls rejected by Groq.** `gpt-oss-20b` sometimes answers in its native tool-call format even though
   AegisRun passes no tools; Groq rejects that with HTTP 400 `tool_use_failed` and returns the model's output as
   `failed_generation`. When the harness asked for a tool choice or tool arguments, that output is the answer, so the
   OpenAI-compatible adapter now converts `{name, arguments}` into the requested JSON. For anything else (a plan, a
   diagnosis) it is a retryable malformed answer.
5. **A tool call is not a plan.** The first version of that conversion also applied to planning, which turned a tool
   call into a plan with zero steps and made the harness fall back to its template plan. Fixed by finding 4's
   restriction; the next harness run used the model's own plan.

Every fix has a unit test with a stubbed provider (`tests/unit/providers.test.mjs`, `context-policy.test.mjs`).

## Gemini (2026-12-12)

A Google Gemini API key on the free tier: **20 requests per model per day**. A harness run needs 25 or more model calls,
so no complete harness run fits in one day's quota for any one model on this tier. Raw rows:
[`results/gemini/`](results/gemini/).

| Model | Scenario | Mode | Hidden acceptance | Tokens | Time |
|---|---|---|---|---|---|
| gemini-3-flash-preview | diagnosis | single-shot | **pass** | 1,119 | 4 s |
| gemini-3-flash-preview | diagnosis | basic agent | **pass** | 38,425 | 46 s |
| gemini-3-flash-preview | diagnosis | harness | excluded: quota ran out mid-run | 13,859 | |
| gemini-3-flash-preview | regression | all three modes | excluded: quota exhausted | | |

An earlier attempt on `gemini-flash-latest` hit HTTP 503 ("high demand") on every model; it is not published because
it was recorded before the outage classification below existed and would show provider outages as model failures.

What the Gemini runs exposed:

6. **The default Gemini model was gone.** AegisRun defaulted to `gemini-2.0-flash`, which this key no longer offers
   (`gemini-2.5-flash` also answers 404 for new users). The default is now Google's maintained `gemini-flash-latest`
   alias.
7. **Thinking tokens were not counted.** Gemini's thinking models bill their reasoning as `thoughtsTokenCount`
   (200+ tokens even for a trivial reply); AegisRun counted only the visible answer. Output usage now includes them.
8. **Provider outages were scored as model failures.** Runs that started while Google returned 503s, or after the
   quota ran out, failed with no model involvement and counted against the mode. A run that ends without passing
   after the provider was unreachable (HTTP 5xx or 429, network errors, an open circuit breaker) is now recorded as an
   infrastructure failure: left out of every rate, counted per mode, and flagged in the report.
9. **Single-shot runs had no retries.** The single-shot mode called the adapter directly, so a transient 503 failed
   it while the loop modes retried. All modes now use the same resilient client.

The quota limit itself is not a bug: with a 12.8-hour wait requested, AegisRun stopped at once instead of retrying
every minute (finding 2).

## Running it yourself

```
AEGIS_CUSTOM_LLM_BASE_URL=https://api.groq.com/openai/v1
AEGIS_CUSTOM_LLM_MODEL=openai/gpt-oss-20b
AEGIS_CUSTOM_LLM_API_KEY=gsk_...
AEGIS_PROVIDER_RETRIES=8
AEGIS_PROVIDER_MAX_DELAY_MS=65000
NODE_USE_ENV_PROXY=1          # only behind an HTTP(S) proxy

npx aegisrun bench run --provider custom --modes standalone,agent,harness --trials 3
```

A harness run used 40,000–95,000 tokens and 25 or more requests here, so a full batch (7 scenarios × 5 modes × 3
trials) needs a paid tier: Groq's free tier allows 200,000 tokens per model per day, Gemini's 20 requests per model per
day. For Gemini set `GEMINI_API_KEY` and `GEMINI_MODEL` and use `--provider gemini`.
