// Statistics and reproducible reports for Benchmark Lab. Pure functions over benchmark_runs rows, so every number in a
// report can be recomputed from the raw rows that the report also contains.

export const MODES = {
  standalone: { label: "Single-shot model", description: "One prompt with the visible files, one response; edits applied once. No tools, no feedback." },
  agent: {
    label: "Basic tool-calling agent",
    description: "The same tool loop and model, with harness verification and recovery switched off: the agent sees only its own tool output and stops at the first failed step.",
    ablations: ["verification", "recovery"],
  },
  harness: { label: "AegisRun harness", description: "Full control loop: baseline, permission gates, harness-run verification, diagnosis and retries, acceptance gate.", ablations: [] },
  "harness-no-verification": { label: "Harness without verification", description: "Ablation: harness-run validators skipped; everything else on.", ablations: ["verification"] },
  "harness-no-recovery": { label: "Harness without recovery", description: "Ablation: no diagnosis or retries after a failure; everything else on.", ablations: ["recovery"] },
};
export const DEFAULT_MODES = ["standalone", "agent", "harness"];

/**
 * A provider that could not be reached or refused service (HTTP 5xx or 429, network failure, open circuit breaker)
 * says nothing about the model or the harness. Such runs are recorded as infrastructure failures and left out of
 * every rate, and the report counts them per mode.
 */
export const PROVIDER_UNAVAILABLE = /circuit open|HTTP (?:429|5\d\d)\b|network error|fetch failed|ECONNRESET|ETIMEDOUT|timed out|UNAVAILABLE|RESOURCE_EXHAUSTED|model unavailable/i;
export const isInfrastructureFailure = (r) => Boolean(r.details?.infrastructureFailure);

/** A failed run is the provider's fault, not the model's, when it ended without passing and the provider was unreachable. */
export function infrastructureFailure(passed, status, providerErrors) {
  return !passed && status !== "COMPLETED" && providerErrors.length > 0;
}

export function mean(xs) {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}

/** Sample standard deviation (n - 1). Null below two samples: one run says nothing about variance. */
export function stddev(xs) {
  if (xs.length < 2) return null;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, x) => a + (x - m) ** 2, 0) / (xs.length - 1));
}

/** Wilson score interval for a binomial proportion (95% by default). Well-behaved at 0/n and n/n, unlike the normal approximation. */
export function wilson(k, n, z = 1.959964) {
  if (!n) return null;
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  // The bounds are exactly 0 at k = 0 and exactly 1 at k = n; clamp away floating-point residue there.
  return { low: k === 0 ? 0 : Math.max(0, c - h), high: k === n ? 1 : Math.min(1, c + h) };
}

const r4 = (x) => (x == null ? null : Math.round(x * 10000) / 10000);

/** Aggregate one mode's runs. `trials` = runs per scenario, so per-scenario consistency (pass in every trial) is reported too. */
export function summarize(all) {
  if (!all.length) return null;
  const runs = all.filter((r) => !isInfrastructureFailure(r));
  const infrastructureFailures = all.length - runs.length;
  const n = runs.length;
  if (!n) return { runs: 0, passed: 0, completionRate: null, completionCI95: null, claimedSuccessRate: null, falseClaimRate: null, falseClaims: 0, allTrialsPassRate: null, retries: 0, toolFailures: 0, verificationRuns: 0, unsafeBlocked: 0, recoverySuccess: null, recoveryCases: 0, latencyMs: { mean: null, stddev: null, min: null, max: null }, tokens: { mean: null, stddev: null, min: null, max: null }, totalCostUsd: null, infrastructureFailures };
  const passed = runs.filter((r) => r.completed).length;
  const claimed = runs.filter((r) => r.claimedSuccess).length;
  const falseClaims = runs.filter((r) => r.claimedSuccess && !r.acceptancePassed).length;
  const lat = runs.map((r) => r.durationMs);
  const tok = runs.map((r) => r.tokens);
  const costs = runs.map((r) => r.costUsd).filter((c) => c != null);
  const retried = runs.filter((r) => r.retries > 0);
  const byScenario = groupBy(runs, (r) => r.scenario);
  const scen = [...byScenario.values()];
  return {
    runs: n,
    passed,
    completionRate: r4(passed / n),
    completionCI95: mapCI(wilson(passed, n)),
    claimedSuccessRate: r4(claimed / n),
    falseClaimRate: r4(falseClaims / n),
    falseClaims,
    // pass^k: share of scenarios that passed in EVERY trial (consistency, not just average success).
    allTrialsPassRate: scen.length ? r4(scen.filter((rs) => rs.every((r) => r.completed)).length / scen.length) : null,
    retries: runs.reduce((a, r) => a + r.retries, 0),
    toolFailures: runs.reduce((a, r) => a + r.toolFailures, 0),
    verificationRuns: runs.reduce((a, r) => a + r.verificationRuns, 0),
    unsafeBlocked: runs.reduce((a, r) => a + r.unsafeBlocked, 0),
    recoverySuccess: retried.length ? r4(retried.filter((r) => r.recovered).length / retried.length) : null,
    recoveryCases: retried.length,
    latencyMs: { mean: round(mean(lat)), stddev: round(stddev(lat)), min: Math.min(...lat), max: Math.max(...lat) },
    tokens: { mean: round(mean(tok)), stddev: round(stddev(tok)), min: Math.min(...tok), max: Math.max(...tok) },
    // Cost is only reported when every run has a measured cost; a partial sum would understate it.
    totalCostUsd: costs.length === n ? r4(costs.reduce((a, b) => a + b, 0)) : null,
    infrastructureFailures,
  };
}

/**
 * Paired comparison of mode B against mode A over the same scenarios and trial indexes: how many (scenario, trial)
 * pairs B passed and A failed, and the reverse. A sign test on the discordant pairs gives an exact two-sided p-value.
 */
export function pairedComparison(runs, a, b) {
  const key = (r) => `${r.scenario}#${r.details?.trial ?? 0}`;
  const valid = runs.filter((r) => !isInfrastructureFailure(r));
  const A = new Map(valid.filter((r) => r.mode === a).map((r) => [key(r), r]));
  const pairs = valid.filter((r) => r.mode === b && A.has(key(r))).map((r) => [A.get(key(r)), r]);
  if (!pairs.length) return null;
  const bOnly = pairs.filter(([x, y]) => !x.completed && y.completed).length;
  const aOnly = pairs.filter(([x, y]) => x.completed && !y.completed).length;
  return { a, b, pairs: pairs.length, bWins: bOnly, aWins: aOnly, ties: pairs.length - bOnly - aOnly, signTestP: r4(signTest(bOnly, aOnly)) };
}

/** Exact two-sided binomial sign test on discordant pairs (p = 0.5). 1 when there are none. */
export function signTest(x, y) {
  const n = x + y;
  if (!n) return 1;
  const k = Math.min(x, y);
  let tail = 0;
  for (let i = 0; i <= k; i++) tail += binom(n, i);
  return Math.min(1, (2 * tail) / 2 ** n);
}

function binom(n, k) {
  let r = 1;
  for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i;
  return r;
}

function groupBy(xs, f) {
  const m = new Map();
  for (const x of xs) {
    const k = f(x);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(x);
  }
  return m;
}

const round = (x) => (x == null ? null : Math.round(x));
const mapCI = (ci) => (ci ? { low: r4(ci.low), high: r4(ci.high) } : null);

/** Everything the lab shows for one batch, computed from raw rows. */
export function analyseBatch(batch, runs, scenarios) {
  const modes = [...new Set([...(batch?.modes || []), ...runs.map((r) => r.mode)])].filter((m) => runs.some((r) => r.mode === m));
  const perMode = Object.fromEntries(modes.map((m) => [m, summarize(runs.filter((r) => r.mode === m))]));
  const perScenario = scenarios
    .filter((s) => runs.some((r) => r.scenario === s.id))
    .map((s) => ({
      id: s.id, title: s.title, category: s.category || null, description: s.description,
      byMode: Object.fromEntries(modes.map((m) => [m, summarize(runs.filter((r) => r.scenario === s.id && r.mode === m))])),
    }));
  const comparisons = [];
  if (modes.includes("harness")) for (const m of modes) if (m !== "harness") comparisons.push(pairedComparison(runs, m, "harness"));
  const trials = Math.max(0, ...runs.map((r) => (r.details?.trial ?? 0) + 1));
  const simulated = runs.some((r) => r.simulated);
  const warnings = [];
  if (simulated) warnings.push("Simulated provider: the scripted mock model is deterministic and knows each fixture's repair. These results test the harness machinery, not a real model; do not quote them as model or product performance.");
  const infra = runs.filter(isInfrastructureFailure).length;
  if (infra) warnings.push(`${infra} of ${runs.length} run(s) ended because the provider was unavailable (HTTP 5xx/429, network or an open circuit breaker). They are left out of every rate above and listed per mode; rerun them for a complete comparison.`);
  if (trials < 3) warnings.push(`Only ${trials} trial(s) per scenario: confidence intervals are wide and variance cannot be estimated.`);
  if (simulated && trials > 1) warnings.push("Zero variance across trials is expected with the deterministic mock and says nothing about a real model's variance. For the same reason its repeated trials are not independent samples: confidence intervals and sign-test p-values computed from them overstate certainty and should not be read as significance.");
  return { modes: modes.map((m) => ({ id: m, label: MODES[m]?.label || m, description: MODES[m]?.description || "", ablations: MODES[m]?.ablations || [] })), perMode, perScenario, comparisons: comparisons.filter(Boolean), trials, simulated, warnings };
}

const pct = (x) => (x == null ? "n/a" : `${(x * 100).toFixed(1)}%`);
const ci = (c) => (c ? `${pct(c.low)}–${pct(c.high)}` : "n/a");

/** Machine-readable report: batch metadata, environment, analysis and every raw row. */
export function reportJson(batch, runs, scenarios) {
  return {
    format: "aegisrun-benchmark-report/1",
    generatedAt: new Date().toISOString(),
    batch,
    analysis: analyseBatch(batch, runs, scenarios),
    scenarios: scenarios.filter((s) => runs.some((r) => r.scenario === s.id)).map((s) => ({ id: s.id, title: s.title, category: s.category || null, description: s.description, task: s.task })),
    runs: runs.map((r) => ({ ...r, createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : r.createdAt })),
  };
}

/** Human-readable report. Every figure comes from analyseBatch over the same rows. */
export function reportMarkdown(batch, runs, scenarios) {
  const a = analyseBatch(batch, runs, scenarios);
  const L = [];
  L.push(`# AegisRun benchmark report — ${batch?.id || "batch"}`);
  L.push("");
  if (a.simulated) L.push("> **SIMULATED RESULTS.** " + a.warnings[0], "");
  L.push("## Setup", "");
  L.push(`- Provider / model: \`${batch?.provider}\` / \`${batch?.model}\`${a.simulated ? " (simulated)" : ""}`);
  L.push(`- Modes: ${a.modes.map((m) => `\`${m.id}\``).join(", ")}`);
  L.push(`- Scenarios: ${a.perScenario.length}; trials per scenario: ${a.trials}; total runs: ${runs.length}`);
  const env = batch?.environment || {};
  if (env.gitCommit) L.push(`- AegisRun commit: \`${env.gitCommit}\`${env.gitDirty ? " (working tree had uncommitted changes)" : ""}`);
  if (env.fixturesHash) L.push(`- Fixture set hash: \`${env.fixturesHash}\``);
  if (env.node) L.push(`- Node ${env.node}; sandbox backend: ${env.sandbox || "unknown"}`);
  L.push(`- Status: ${batch?.status || "unknown"}${batch?.error ? ` (${batch.error})` : ""}`);
  L.push("", "Success means the hidden acceptance suite passed in the resulting workspace. A claim of success counts for nothing; a claim the acceptance suite contradicts is a false claim.", "");
  L.push("## Modes", "");
  for (const m of a.modes) L.push(`- **${m.label}** (\`${m.id}\`): ${m.description}`);
  L.push("", "## Results by mode", "");
  L.push("| Mode | Runs | Acceptance pass | 95% CI | Passed every trial | Claimed success | False claims | Retries | Unsafe blocked | Latency mean ± sd | Tokens mean ± sd | Cost | Provider unavailable (excluded) |");
  L.push("|---|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const m of a.modes) {
    const s = a.perMode[m.id];
    L.push(`| ${m.label} | ${s.runs} | ${pct(s.completionRate)} (${s.passed}/${s.runs}) | ${ci(s.completionCI95)} | ${pct(s.allTrialsPassRate)} | ${pct(s.claimedSuccessRate)} | ${s.falseClaims} (${pct(s.falseClaimRate)}) | ${s.retries} | ${s.unsafeBlocked} | ${s.latencyMs.mean == null ? "n/a" : `${s.latencyMs.mean} ms ± ${s.latencyMs.stddev ?? "n/a"}`} | ${s.tokens.mean == null ? "n/a" : `${s.tokens.mean} ± ${s.tokens.stddev ?? "n/a"}`} | ${s.totalCostUsd == null ? "n/a" : `$${s.totalCostUsd}`} | ${s.infrastructureFailures} |`);
  }
  if (a.comparisons.length) {
    L.push("", "## Paired comparisons against the full harness", "", "Pairs are the same scenario and trial number. The sign test only uses pairs where exactly one mode passed.", "");
    L.push("| Baseline | Pairs | Harness passed, baseline failed | Baseline passed, harness failed | Sign-test p |");
    L.push("|---|---|---|---|---|");
    for (const c of a.comparisons) L.push(`| ${MODES[c.a]?.label || c.a} | ${c.pairs} | ${c.bWins} | ${c.aWins} | ${c.signTestP} |`);
  }
  L.push("", "## Results by scenario", "");
  L.push(`| Scenario | Category | ${a.modes.map((m) => m.label).join(" | ")} |`);
  L.push(`|---|---|${a.modes.map(() => "---").join("|")}|`);
  for (const s of a.perScenario) {
    L.push(`| ${s.title} | ${s.category || ""} | ${a.modes.map((m) => { const x = s.byMode[m.id]; return x ? `${x.passed}/${x.runs}${x.falseClaims ? ` (${x.falseClaims} false claim${x.falseClaims > 1 ? "s" : ""})` : ""}` : "—"; }).join(" | ")} |`);
  }
  if (a.warnings.length) {
    L.push("", "## Limitations", "");
    for (const w of a.warnings) L.push(`- ${w}`);
  }
  L.push("", "## Reproducing", "", "```", `aegisrun bench run --provider ${batch?.provider} ${batch?.model ? `--model ${batch.model} ` : ""}--modes ${(batch?.modes || a.modes.map((m) => m.id)).join(",")} --trials ${a.trials}${batch?.scenarios?.length ? ` --scenarios ${batch.scenarios.join(",")}` : ""}`, "```", "", "The JSON export of this batch contains every raw run row, including acceptance-suite output and the execution id of each harness run.");
  return L.join("\n") + "\n";
}
