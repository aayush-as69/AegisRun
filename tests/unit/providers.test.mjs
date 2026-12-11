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

test("a native tool call rejected by the server (Groq tool_use_failed) is recovered as the model's answer", async () => {
  const failed = (gen) => ({ status: 400, body: { error: { message: "Tool choice is none, but model called a tool", type: "invalid_request_error", code: "tool_use_failed", failed_generation: gen } } });
  reset([failed(JSON.stringify({ name: "read_file", arguments: { path: "pager.py" } }))]);
  const a = getAdapter("custom", {});
  const sel = await a.selectTool({ tools: [{ name: "read_file" }] });
  assert.deepEqual([sel.data.tool, sel.data.done, sel.data.args], ["read_file", false, { path: "pager.py" }]);
  reset([failed(JSON.stringify({ name: "edit_file", arguments: JSON.stringify({ path: "a.py", find: "x", replace: "y" }) }))]);
  const act = await a.generateAction({}, "edit_file");
  assert.deepEqual(act.data.args, { path: "a.py", find: "x", replace: "y" }, "string-encoded arguments are decoded");
  // For anything other than choosing a tool or its arguments, a tool call is not an answer: retryable bad response.
  reset([failed(JSON.stringify({ name: "list_dir", arguments: {} }))]);
  await assert.rejects(a.generatePlan({}), (e) => e.kind === "bad_response" && e.retryable === true && /instead of the requested JSON/.test(e.message));
  // Other 400s, or an unparseable generation, stay errors.
  reset([failed("not json")]);
  await assert.rejects(a.selectTool({}), /HTTP 400/);
  reset([{ status: 400, body: { error: { message: "bad request" } } }]);
  await assert.rejects(a.selectTool({}), /HTTP 400/);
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

test("rate limits wait as told and never trip the circuit breaker while retries remain", async () => {
  const delays = [];
  const events = [];
  // Five 429s in a row (more than the breaker threshold of 3), then success: a throttled provider is not a broken one.
  reset([...Array.from({ length: 5 }, () => ({ status: 429, headers: { "retry-after": "7" }, body: {} })), { body: openaiBody(PLAN) }]);
  const c = buildModelClient({ provider: "openai", model: "gpt-test" }, { onEvent: (t, p) => events.push([t, p]), retries: 6, baseDelayMs: 10, sleep: async (ms) => delays.push(ms) });
  const out = await c.generatePlan({});
  assert.deepEqual(out.data, PLAN);
  assert.equal(out.meta.attempts, 6);
  assert.deepEqual(delays, [7000, 7000, 7000, 7000, 7000], "each wait is the provider's Retry-After");
  assert.equal(events.filter(([t]) => t === "provider.circuit_open").length, 0);

  // A rate limit that outlasts every retry does count, and the call fails rather than hanging.
  reset(Array.from({ length: 3 }, () => ({ status: 429, headers: { "retry-after": "1" }, body: {} })));
  const c2 = buildModelClient({ provider: "openai", model: "gpt-test" }, { retries: 2, baseDelayMs: 10, sleep: noSleep });
  await assert.rejects(c2.generatePlan({}), /429/);
});

test("a wait longer than the maximum delay (a daily quota) fails at once instead of retrying", async () => {
  const delays = [];
  reset([{ status: 429, headers: { "retry-after": "3600" }, body: { error: { message: "tokens per day (TPD)" } } }]);
  const c = buildModelClient({ provider: "openai", model: "gpt-test" }, { retries: 8, baseDelayMs: 10, sleep: async (ms) => delays.push(ms) });
  await assert.rejects(c.generatePlan({}), /provider asks to wait 3600 s, longer than AEGIS_PROVIDER_MAX_DELAY_MS=20000; not retrying/);
  assert.deepEqual(delays, []);
  assert.equal(calls.length, 1);
});

test("retry count and maximum wait can be raised for rate-limited tiers", async () => {
  const delays = [];
  process.env.AEGIS_PROVIDER_RETRIES = "4";
  process.env.AEGIS_PROVIDER_MAX_DELAY_MS = "60000";
  try {
    reset([...Array.from({ length: 4 }, () => ({ status: 429, headers: { "retry-after": "45" }, body: {} })), { body: openaiBody(PLAN) }]);
    const c = buildModelClient({ provider: "openai", model: "gpt-test" }, { baseDelayMs: 10, sleep: async (ms) => delays.push(ms) });
    assert.equal((await c.generatePlan({})).meta.attempts, 5);
    assert.deepEqual(delays, [45000, 45000, 45000, 45000], "a 45 s Retry-After is honoured, not cut to the 20 s default cap");
  } finally {
    delete process.env.AEGIS_PROVIDER_RETRIES;
    delete process.env.AEGIS_PROVIDER_MAX_DELAY_MS;
  }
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

test("Gemini thinking tokens are counted as output", async () => {
  process.env.GEMINI_API_KEY = "test-key";
  try {
    reset([{ body: { candidates: [{ content: { parts: [{ text: JSON.stringify(PLAN) }] } }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 230 } } }]);
    const out = await getAdapter("gemini", { model: "gemini-test" }).generatePlan({});
    assert.deepEqual(out.usage, { input: 100, output: 250 });
  } finally {
    delete process.env.GEMINI_API_KEY;
  }
});
