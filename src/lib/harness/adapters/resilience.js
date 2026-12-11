// Model client = routing + retries + circuit breakers + explicit fallbacks + cost accounting, over plain adapters.
//
//   routing:   a different provider/model per role (planning, codegen, diagnosis, summarization, recovery)
//   retries:   exponential backoff with jitter for retryable errors (rate limits, 5xx, timeouts, malformed JSON);
//              Retry-After is honoured (capped)
//   breaker:   per provider+model; opens after N consecutive failures, half-opens after a cooldown
//   fallback:  ONLY to providers listed explicitly in the execution's config. "mock" is never used as a fallback for a
//              real provider (it would turn a provider outage into simulated output).
//   events:    every failure, retry, breaker change and fallback is reported through onEvent into the execution trace
//   cost:      priced only from configured prices (AEGIS_PRICE_<PROVIDER>_IN_PER_MTOK / _OUT_PER_MTOK, or the global
//              AEGIS_PRICE_IN_PER_MTOK / AEGIS_PRICE_OUT_PER_MTOK); otherwise costUsd is null (unknown), never guessed.
import { getAdapter, defaultModelFor, listProviders } from "./index.js";

export const ROLES_BY_METHOD = {
  generatePlan: "planning",
  selectTool: "codegen",
  generateAction: "codegen",
  diagnoseFailure: "diagnosis",
  proposeRecovery: "recovery",
  summarizeContext: "summarization",
  standalone: "codegen",
};
export const ROUTING_ROLES = ["planning", "codegen", "diagnosis", "summarization", "recovery"];

const sleepDefault = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- circuit breaker

export class CircuitBreaker {
  constructor({ threshold = 3, cooldownMs = 30_000, now = () => Date.now() } = {}) {
    this.threshold = threshold;
    this.cooldownMs = cooldownMs;
    this.now = now;
    this.failures = 0;
    this.openedAt = null;
  }
  get state() {
    if (this.openedAt === null) return "closed";
    return this.now() - this.openedAt >= this.cooldownMs ? "half-open" : "open";
  }
  allow() {
    return this.state !== "open";
  }
  success() {
    this.failures = 0;
    this.openedAt = null;
  }
  /** Returns true when this failure opened (or re-opened) the breaker. */
  failure() {
    if (this.state === "half-open") {
      this.openedAt = this.now();
      return true;
    }
    this.failures++;
    if (this.failures >= this.threshold && this.openedAt === null) {
      this.openedAt = this.now();
      return true;
    }
    return false;
  }
}

const breakers = (globalThis.__aegisBreakers ??= new Map());
export function breakerFor(key, opts) {
  if (!breakers.has(key)) breakers.set(key, new CircuitBreaker(opts));
  return breakers.get(key);
}
export const breakerStates = () => [...breakers.entries()].map(([key, b]) => ({ key, state: b.state, failures: b.failures }));
export const resetBreakers = () => breakers.clear();

// ---------------------------------------------------------------- pricing

export function priceFor(provider) {
  const P = provider.toUpperCase();
  const num = (k) => (process.env[k] === undefined || process.env[k] === "" ? null : Number(process.env[k]));
  const inp = num(`AEGIS_PRICE_${P}_IN_PER_MTOK`) ?? num("AEGIS_PRICE_IN_PER_MTOK");
  const outp = num(`AEGIS_PRICE_${P}_OUT_PER_MTOK`) ?? num("AEGIS_PRICE_OUT_PER_MTOK");
  if (provider === "mock" || inp === null || outp === null || !Number.isFinite(inp) || !Number.isFinite(outp)) return null;
  return { inPerMtok: inp, outPerMtok: outp };
}
export function costOf(provider, usage) {
  const p = priceFor(provider);
  if (!p || !usage) return null;
  return ((usage.input || 0) * p.inPerMtok + (usage.output || 0) * p.outPerMtok) / 1_000_000;
}

// ---------------------------------------------------------------- one target with retries

export class ProviderTarget {
  constructor({ provider, model, adapterOptions = {}, retries = 2, baseDelayMs = 500, maxDelayMs = 20_000, breaker = {}, sleep = sleepDefault, onEvent = () => {} }) {
    this.provider = provider;
    this.adapter = getAdapter(provider, { ...adapterOptions, model });
    this.model = model || this.adapter.model || defaultModelFor(provider);
    this.retries = retries;
    this.baseDelayMs = baseDelayMs;
    this.maxDelayMs = maxDelayMs;
    this.breaker = breakerFor(`${provider}:${this.model}`, breaker);
    this.sleep = sleep;
    this.onEvent = onEvent;
    this.simulated = Boolean(this.adapter.simulated);
  }
  async call(method, args, role) {
    if (!this.breaker.allow()) {
      const e = new Error(`circuit open for ${this.provider}:${this.model}`);
      e.kind = "circuit_open";
      throw e;
    }
    let attempt = 0;
    for (;;) {
      attempt++;
      try {
        const out = await this.adapter[method](...args);
        this.breaker.success();
        return { ...out, meta: { ...(out.meta || {}), provider: this.provider, model: out.meta?.model || this.model, role, attempts: attempt, costUsd: costOf(this.provider, out.usage) } };
      } catch (e) {
        const retryable = Boolean(e.retryable);
        // A rate limit means "slow down", not "this provider is broken": while retries remain, wait as asked
        // (Retry-After) without counting towards the circuit breaker. Only a rate limit that outlasts every retry counts.
        // A wait longer than we are willing to sleep (e.g. a daily quota that resets in hours) is not worth retrying.
        const tooLong = e.retryAfterMs != null && e.retryAfterMs > this.maxDelayMs;
        if (tooLong) e.message = `${e.message} (provider asks to wait ${Math.round(e.retryAfterMs / 1000)} s, longer than AEGIS_PROVIDER_MAX_DELAY_MS=${this.maxDelayMs}; not retrying)`;
        const throttled = e.kind === "rate_limit" && retryable && !tooLong && attempt <= this.retries;
        const opened = throttled ? false : this.breaker.failure();
        this.onEvent("provider.failed", { provider: this.provider, model: this.model, role, method, attempt, kind: e.kind || "error", status: e.status ?? null, error: String(e.message).slice(0, 300), retryable });
        if (opened) this.onEvent("provider.circuit_open", { provider: this.provider, model: this.model, cooldownMs: this.breaker.cooldownMs });
        if (!retryable || tooLong || attempt > this.retries || (!throttled && !this.breaker.allow())) {
          e.attempts = attempt;
          throw e;
        }
        const backoff = Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** (attempt - 1));
        const delay = Math.min(this.maxDelayMs, Math.max(e.retryAfterMs ?? 0, Math.round(backoff * (0.5 + Math.random() / 2))));
        this.onEvent("provider.retry", { provider: this.provider, model: this.model, role, attempt, delayMs: delay, reason: e.kind || "error" });
        await this.sleep(delay);
      }
    }
  }
}

// ---------------------------------------------------------------- chain (primary + explicit fallbacks)

export class ProviderChain {
  constructor(targets, onEvent = () => {}) {
    if (!targets.length) throw new Error("no provider configured");
    this.targets = targets;
    this.onEvent = onEvent;
  }
  get simulated() {
    return this.targets[0].simulated;
  }
  async call(method, args, role) {
    let last;
    for (let i = 0; i < this.targets.length; i++) {
      const t = this.targets[i];
      try {
        const out = await t.call(method, args, role);
        if (i > 0) out.meta = { ...out.meta, fallbackFrom: this.targets[0].provider };
        return out;
      } catch (e) {
        last = e;
        const next = this.targets[i + 1];
        if (next) this.onEvent("provider.fallback", { from: `${t.provider}:${t.model}`, to: `${next.provider}:${next.model}`, role, method, reason: e.kind || String(e.message).slice(0, 120) });
      }
    }
    throw last;
  }
}

/**
 * Validate and normalise model configuration.
 * cfg: { provider, model, fallbacks?: [{provider, model}], routing?: { <role>: {provider, model, fallbacks?} } }
 */
export function normaliseModelConfig(cfg) {
  const known = new Map(listProviders().map((p) => [p.id, p]));
  const check = (t, where) => {
    if (!t?.provider) throw new Error(`${where}: provider is required`);
    const p = known.get(t.provider);
    if (!p) throw new Error(`${where}: unknown provider '${t.provider}'`);
    if (!p.configured) throw new Error(`${where}: provider '${t.provider}' is not configured (set ${p.envVars.join(", ")})`);
    return { provider: t.provider, model: t.model || undefined };
  };
  const primary = check(cfg, "model");
  const fb = (list, where, prim) =>
    (list || []).map((f, i) => {
      const t = check(f, `${where}.fallbacks[${i}]`);
      if (t.provider === "mock" && prim.provider !== "mock") throw new Error(`${where}: 'mock' cannot be a fallback for a real provider (it would turn an outage into simulated output)`);
      return t;
    });
  const out = { ...primary, fallbacks: fb(cfg.fallbacks, "model", primary), routing: {} };
  for (const [role, r] of Object.entries(cfg.routing || {})) {
    if (!ROUTING_ROLES.includes(role)) throw new Error(`routing: unknown role '${role}' (use ${ROUTING_ROLES.join(", ")})`);
    const p = check(r, `routing.${role}`);
    if (p.provider === "mock" && primary.provider !== "mock") throw new Error(`routing.${role}: 'mock' cannot be mixed with a real provider`);
    out.routing[role] = { ...p, fallbacks: fb(r.fallbacks, `routing.${role}`, p) };
  }
  return out;
}

/**
 * The object the orchestrator talks to. Same method surface as an adapter; each method is routed to its role's chain.
 */
export function buildModelClient(modelCfg, { adapterOptions = {}, onEvent = () => {}, retries, baseDelayMs, sleep } = {}) {
  const cfg = normaliseModelConfig(modelCfg);
  // Rate-limited tiers (e.g. a few thousand tokens per minute) need more and longer waits than the defaults;
  // AEGIS_PROVIDER_RETRIES (0-10) and AEGIS_PROVIDER_MAX_DELAY_MS (1 s - 5 min) let operators say so.
  const envInt = (k, lo, hi) => {
    const n = Number(process.env[k]);
    return Number.isInteger(n) && n >= lo && n <= hi ? n : undefined;
  };
  const tuned = { retries: retries ?? envInt("AEGIS_PROVIDER_RETRIES", 0, 10), maxDelayMs: envInt("AEGIS_PROVIDER_MAX_DELAY_MS", 1000, 300_000) };
  const mk = (t) => new ProviderTarget({ ...t, adapterOptions, baseDelayMs, sleep, onEvent, ...Object.fromEntries(Object.entries(tuned).filter(([, v]) => v !== undefined)) });
  const chains = new Map();
  const chainFor = (role) => {
    const key = cfg.routing[role] ? role : "_default";
    if (!chains.has(key)) {
      const r = cfg.routing[role] || cfg;
      chains.set(key, new ProviderChain([mk(r), ...r.fallbacks.map(mk)], onEvent));
    }
    return chains.get(key);
  };
  const client = { config: cfg, simulated: chainFor("planning").simulated };
  for (const [method, role] of Object.entries(ROLES_BY_METHOD)) client[method] = (...args) => chainFor(role).call(method, args, role);
  return client;
}
