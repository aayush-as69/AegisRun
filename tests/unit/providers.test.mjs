// Provider adapter contract tests against a stubbed fetch: request shape, response parsing, error classification,
// retries, Retry-After, circuit breaker, explicit fallback, routing, cost. No network, no keys.
import test from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL ||= "postgresql://unused@127.0.0.1:1/unused";
Object.assign(process.env, {
  OPENAI_API_KEY: "sk-test-openai-000000000000", ANTHROPIC_API_KEY: "test-anthropic-key", GEMINI_API_KEY: "test-gemini-key",
  OPENROUTER_API_KEY: "test-or-key", OPENROUTER_MODEL: "vendor/model-x", OLLAMA_MODEL: "llama-test",
  AEGIS_CUSTOM_LLM_BASE_URL: "http://127.0.0.1:9999/v1", AEGIS_CUSTOM_LLM_MODEL: "local-1",
});
const { getAdapter, listProviders } = await import("../../src/lib/harness/adapters/index.js");
const { buildModelClient, normaliseModelConfig, CircuitBreaker, costOf, resetBreakers } = await import("../../src/lib/harness/adapters/resilience.js");

const calls = [];
let script = [];
globalThis.fetch = async (url, init) => {
  calls.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
  const next = script.shift();
  if (!next) throw new Error("unexpected fetch");
  if (next instanceof Error) throw next;
  return new Response(typeof next.body === "string" ? next.body : JSON.stringify(next.body), { status: next.status || 200, headers: next.headers || {} });
};
const reset = (s) => {
  calls.length = 0;
  script = s;
  resetBreakers();
};
const PLAN = { steps: [{ title: "Inspect", kind: "inspect", description: "", dependsOn: [] }] };
const openaiBody = (obj, model = "gpt-test") => ({ model, choices: [{ message: { content: JSON.stringify(obj) } }], usage: { prompt_tokens: 11, completion_tokens: 7 } });
const noSleep = async () => {};

test("every registered real provider is listed with capabilities", () => {
  const ids = listProviders().map((p) => p.id);
  for (const id of ["mock", "openai", "anthropic", "gemini", "openrouter", "ollama", "custom"]) assert.ok(ids.includes(id), id);
  for (const p of listProviders()) assert.ok(p.capabilities?.structuredOutput, p.id);
});

test("OpenAI: request shape, JSON mode, usage", async () => {
  reset([{ body: openaiBody(PLAN) }]);
  const out = await getAdapter("openai", { model: "gpt-test" }).generatePlan({ task: "t" });
  assert.deepEqual(out.data, PLAN);
  assert.deepEqual(out.usage, { input: 11, output: 7 });
  assert.equal(calls[0].url, "https://api.openai.com/v1/chat/completions");
  assert.equal(calls[0].headers.Authorization, `Bearer ${process.env.OPENAI_API_KEY}`);
  assert.equal(calls[0].body.response_format.type, "json_object");
  assert.equal(calls[0].body.messages[0].role, "system");
});

test("Anthropic: Messages API shape and parsing", async () => {
  reset([{ body: { model: "claude-test", content: [{ type: "text", text: JSON.stringify(PLAN) }], usage: { input_tokens: 20, output_tokens: 5 } } }]);
  const out = await getAdapter("anthropic", { model: "claude-test" }).generatePlan({ task: "t" });
  assert.deepEqual(out.data, PLAN);
  assert.deepEqual(out.usage, { input: 20, output: 5 });
  assert.equal(calls[0].url, "https://api.anthropic.com/v1/messages");
  assert.equal(calls[0].headers["x-api-key"], "test-anthropic-key");
  assert.equal(calls[0].headers["anthropic-version"], "2023-06-01");
  assert.equal(typeof calls[0].body.system, "string");
  assert.equal(calls[0].body.messages[0].role, "user");
  assert.ok(calls[0].body.max_tokens > 0);
});

test("Gemini: generateContent shape and parsing", async () => {
  reset([{ body: { candidates: [{ content: { parts: [{ text: JSON.stringify(PLAN) }] } }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 4 } } }]);
  const out = await getAdapter("gemini", { model: "gemini-test" }).generatePlan({ task: "t" });
  assert.deepEqual(out.data, PLAN);
  assert.match(calls[0].url, /models\/gemini-test:generateContent$/);
  assert.equal(calls[0].headers["x-goog-api-key"], "test-gemini-key");
  assert.equal(calls[0].body.generationConfig.responseMimeType, "application/json");
});

test("OpenRouter, Ollama and custom endpoints use the OpenAI wire format with their own base URL and key", async () => {
  reset([{ body: openaiBody(PLAN) }, { body: openaiBody(PLAN) }, { body: openaiBody(PLAN) }]);
  await getAdapter("openrouter").generatePlan({});
  await getAdapter("ollama").generatePlan({});
  await getAdapter("custom").generatePlan({});
  assert.equal(calls[0].url, "https://openrouter.ai/api/v1/chat/completions");
  assert.equal(calls[0].headers.Authorization, "Bearer test-or-key");
  assert.equal(calls[0].body.model, "vendor/model-x");
  assert.equal(calls[1].url, "http://127.0.0.1:11434/v1/chat/completions");
  assert.equal(calls[1].headers.Authorization, undefined, "ollama needs no key");
  assert.equal(calls[2].url, "http://127.0.0.1:9999/v1/chat/completions");
});

test("errors are classified: auth is not retried; malformed output is", async () => {
  reset([{ status: 401, body: { error: "bad key" } }]);
  await assert.rejects(() => getAdapter("openai").generatePlan({}), (e) => e.kind === "auth" && e.retryable === false);
  reset([{ body: { choices: [{ message: { content: "not json at all" } }] } }]);
  await assert.rejects(() => getAdapter("openai").generatePlan({}), (e) => e.kind === "bad_response" && e.retryable === true);
  reset([new TypeError("fetch failed")]);
  await assert.rejects(() => getAdapter("openai").generatePlan({}), (e) => e.kind === "network" && e.retryable);
});

test("retries honour Retry-After and recover; events are reported", async () => {
  const events = [];
  const delays = [];
  reset([{ status: 429, headers: { "retry-after": "2" }, body: {} }, { status: 503, body: {} }, { body: openaiBody(PLAN) }]);
  const c = buildModelClient({ provider: "openai", model: "gpt-test" }, { onEvent: (t, p) => events.push([t, p]), retries: 2, baseDelayMs: 10, sleep: async (ms) => delays.push(ms) });
  const out = await c.generatePlan({});
  assert.deepEqual(out.data, PLAN);
  assert.equal(out.meta.attempts, 3);
  assert.equal(delays[0], 2000, "Retry-After seconds respected");
  assert.equal(events.filter(([t]) => t === "provider.failed").length, 2);
  assert.equal(events.filter(([t]) => t === "provider.retry").length, 2);
});

test("explicit fallback takes over and is visible; the primary is not silently replaced by mock", async () => {
  const events = [];
  reset([{ status: 500, body: {} }, { status: 500, body: {} }, { body: { model: "claude-test", content: [{ type: "text", text: JSON.stringify(PLAN) }], usage: { input_tokens: 1, output_tokens: 1 } } }]);
  const c = buildModelClient({ provider: "openai", model: "gpt-test", fallbacks: [{ provider: "anthropic", model: "claude-test" }] }, { onEvent: (t, p) => events.push([t, p]), retries: 1, sleep: noSleep });
  const out = await c.generatePlan({});
  assert.equal(out.meta.provider, "anthropic");
  assert.equal(out.meta.fallbackFrom, "openai");
  assert.ok(events.some(([t, p]) => t === "provider.fallback" && p.to === "anthropic:claude-test"));
  assert.throws(() => normaliseModelConfig({ provider: "openai", fallbacks: [{ provider: "mock" }] }), /cannot be a fallback/);
  assert.throws(() => normaliseModelConfig({ provider: "openai", routing: { planning: { provider: "mock" } } }), /cannot be mixed/);
});

test("without a fallback, a provider outage fails the call (no silent substitution)", async () => {
  reset([{ status: 500, body: {} }, { status: 500, body: {} }]);
  const c = buildModelClient({ provider: "openai" }, { retries: 1, sleep: noSleep });
  await assert.rejects(() => c.generatePlan({}), (e) => e.kind === "server");
});

test("circuit breaker opens after repeated failures, rejects fast, then half-opens", () => {
  let now = 0;
  const b = new CircuitBreaker({ threshold: 2, cooldownMs: 1000, now: () => now });
  assert.equal(b.failure(), false);
  assert.equal(b.failure(), true);
  assert.equal(b.state, "open");
  assert.equal(b.allow(), false);
  now = 1500;
  assert.equal(b.state, "half-open");
  assert.equal(b.failure(), true, "a failure while half-open re-opens");
  now = 3000;
  b.success();
  assert.equal(b.state, "closed");
});

test("an open circuit skips straight to the fallback without calling the primary", async () => {
  reset([{ status: 500, body: {} }, { status: 500, body: {} }, { status: 500, body: {} }, { body: openaiBody(PLAN, "or") }]);
  const c = buildModelClient({ provider: "openai", fallbacks: [{ provider: "openrouter" }] }, { retries: 2, sleep: noSleep });
  await c.generatePlan({}); // 3 failures on openai open its breaker (threshold 3), then openrouter answers
  const before = calls.length;
  script = [{ body: openaiBody(PLAN, "or") }];
  const out = await c.generatePlan({});
  assert.equal(out.meta.provider, "openrouter");
  assert.equal(calls.length - before, 1, "primary was not called while its circuit is open");
  assert.match(calls.at(-1).url, /openrouter/);
});

test("routing sends each role to its own provider", async () => {
  reset([{ body: { model: "c", content: [{ type: "text", text: JSON.stringify(PLAN) }] } }, { body: openaiBody({ done: true }) }]);
  const c = buildModelClient({ provider: "openai", routing: { planning: { provider: "anthropic" } } }, { sleep: noSleep });
  assert.equal((await c.generatePlan({})).meta.provider, "anthropic");
  const sel = await c.selectTool({});
  assert.equal(sel.meta.provider, "openai");
  assert.equal(sel.meta.role, "codegen");
  assert.throws(() => normaliseModelConfig({ provider: "openai", routing: { vibes: { provider: "openai" } } }), /unknown role/);
});

test("unconfigured providers are rejected at configuration time", () => {
  const saved = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    assert.throws(() => normaliseModelConfig({ provider: "openai", fallbacks: [{ provider: "anthropic" }] }), /not configured/);
  } finally {
    process.env.ANTHROPIC_API_KEY = saved;
  }
});

test("cost is computed only from configured prices; otherwise unknown (null)", () => {
  assert.equal(costOf("openai", { input: 1000, output: 1000 }), null);
  process.env.AEGIS_PRICE_OPENAI_IN_PER_MTOK = "2";
  process.env.AEGIS_PRICE_OPENAI_OUT_PER_MTOK = "8";
  try {
    assert.equal(costOf("openai", { input: 1_000_000, output: 500_000 }), 6);
    assert.equal(costOf("mock", { input: 1_000_000, output: 1 }), null, "simulated calls have no cost");
  } finally {
    delete process.env.AEGIS_PRICE_OPENAI_IN_PER_MTOK;
    delete process.env.AEGIS_PRICE_OPENAI_OUT_PER_MTOK;
  }
});
