# Model adapter guide

Files: `src/lib/harness/adapters/index.js` (adapters + registry), `adapters/resilience.js` (model client),
`adapters/mock.js` (simulated provider). Tests: `tests/unit/providers.test.mjs` (contract tests against a stubbed `fetch`).

## Providers

| id | Wire format | Configure |
|---|---|---|
| `openai` | Chat Completions, `response_format: json_object` | `OPENAI_API_KEY`, `OPENAI_MODEL`, `OPENAI_BASE_URL` |
| `anthropic` | Messages API (`anthropic-version: 2023-06-01`) | `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL`, `ANTHROPIC_BASE_URL` (host root, no `/v1`) |
| `gemini` | `generateContent`, `responseMimeType: application/json` | `GEMINI_API_KEY`, `GEMINI_MODEL` |
| `openrouter` | OpenAI-compatible | `OPENROUTER_API_KEY`, `OPENROUTER_MODEL` |
| `ollama` | OpenAI-compatible `/v1`, no key | `OLLAMA_MODEL`, `OLLAMA_BASE_URL` |
| `custom` | any OpenAI-compatible server | `AEGIS_CUSTOM_LLM_BASE_URL`, `AEGIS_CUSTOM_LLM_MODEL`, optional key |
| `mock` | scripted, deterministic, **simulated** | nothing; must be selected explicitly |

The real adapters were tested against recorded request/response shapes, **not** against the live services (no
credentials in the development environment).

Hosted OpenAI-compatible APIs work through `custom`. Example, Groq (tested live with `openai/gpt-oss-120b`):

```
AEGIS_CUSTOM_LLM_BASE_URL=https://api.groq.com/openai/v1
AEGIS_CUSTOM_LLM_MODEL=openai/gpt-oss-120b
AEGIS_CUSTOM_LLM_API_KEY=gsk_...
AEGIS_PROVIDER_RETRIES=8              # free tiers allow a few thousand tokens per minute
AEGIS_PROVIDER_MAX_DELAY_MS=65000
```

## The adapter contract

An adapter extends `LLMJsonAdapter` and implements one method:

```js
async complete(system, user) -> { text, usage: { input, output } | null, model }
```

The base class turns that into the seven harness calls (`generatePlan`, `selectTool`, `generateAction`,
`diagnoseFailure`, `proposeRecovery`, `summarizeContext`, `standalone`), each returning `{ data, usage, meta }`, where
`data` is one parsed JSON object. Throw `ProviderError` with a `kind` (`auth`, `rate_limit`, `server`, `timeout`,
`network`, `bad_request`, `bad_response`, `not_configured`) and `retryable`; `postJson()` does this for HTTP.

Register it:

```js
registerAdapter("myprovider", {
  factory: (opts) => new MyAdapter(opts),
  describe: () => ({ id: "myprovider", label: "…", configured: Boolean(process.env.MY_KEY), simulated: false,
                     models: [process.env.MY_MODEL], envVars: ["MY_KEY", "MY_MODEL"], capabilities: { … } }),
});
```

Adapters only propose. They never execute tools, change state or approve anything.

## The model client (what the orchestrator uses)

`buildModelClient({ provider, model, fallbacks, routing })`:

* **Routing**: each harness call has a role: `generatePlan` → planning, `selectTool`/`generateAction` → codegen,
  `diagnoseFailure` → diagnosis, `proposeRecovery` → recovery, `summarizeContext` → summarization.
* **Retries**: retryable errors (rate limit, 5xx, timeout, network, malformed JSON) retry with exponential backoff and
  jitter; `Retry-After` is honoured (capped at 20 s).
* **Circuit breaker** per provider+model: opens after 3 consecutive failures, rejects immediately while open, half-opens
  after 30 s.
* **Fallbacks**: only the providers listed in the execution's config, in order. `mock` is rejected as a fallback (or a
  routing target) for a real provider. Unconfigured providers are rejected when the execution is created.
* **Trace**: `provider.failed`, `provider.retry`, `provider.circuit_open`, `provider.fallback` events, and each
  `model.call` records provider, model, role, attempts, `fallbackFrom` and cost.
* **Cost**: `AEGIS_PRICE_<PROVIDER>_IN_PER_MTOK` / `_OUT_PER_MTOK` (or the global pair). No price configured → cost is
  `null` (unknown), never an invented number. Accumulated in `executions.cost_usd`.
* **Budget**: `maxTotalTokens` per execution → `BUDGET_EXCEEDED`.

Not implemented: streaming, native tool-calling APIs (the harness mediates tools through JSON proposals by design),
live health probes (health = configured + breaker state), automatic context-window discovery.
