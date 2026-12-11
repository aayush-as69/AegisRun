"use client";

import { AlertTriangle, CheckCircle2, Clock, Download, FlaskConical, GitCompare, Play } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Badge, EmptyState, ErrorNote, Panel, ProgressBar, Spinner } from "@/components/ui";
import { formatDuration, formatNumber, percent, timeAgo } from "@/lib/format";
import { getJson, postJson } from "@/lib/client";

const MODE_COLORS = { standalone: "#ff6070", agent: "#f5a524", harness: "#6d7dff", "harness-no-verification": "#22c3a6", "harness-no-recovery": "#b48cff" };
const color = (m) => MODE_COLORS[m] || "#8a93a8";
const ci = (c) => (c ? `${percent(c.low)}–${percent(c.high)}` : "n/a");
const sd = (x) => (x?.stddev == null ? "" : ` ± ${formatNumber(x.stddev)}`);

function ModeChip({ mode, checked, onChange, disabled }) {
  return (
    <label className={`mode-chip${checked ? " on" : ""}`} title={mode.description} style={{ "--chip": color(mode.id) }}>
      <input type="checkbox" checked={checked} onChange={onChange} disabled={disabled} />
      <span className="mode-dot" />
      {mode.label}
    </label>
  );
}

export default function BenchmarkLab() {
  const [data, setData] = useState(null);
  const [providers, setProviders] = useState([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [provider, setProvider] = useState("mock");
  const [trials, setTrials] = useState(3);
  const [modes, setModes] = useState(null);
  const [batch, setBatch] = useState("");

  async function load(selected = batch) {
    try {
      const payload = await getJson(`/api/benchmarks${selected ? `?batch=${selected}` : ""}`);
      setData(payload);
      setModes((m) => m ?? payload.catalog.defaultModes);
      setError("");
    } catch (err) {
      setError(err.message);
    }
  }

  useEffect(() => {
    load();
    getJson("/api/settings").then((p) => setProviders(p.providers ?? [])).catch(() => {});
    const timer = setInterval(() => load(), 4000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [batch]);

  async function start() {
    setBusy(true);
    setError("");
    try {
      await postJson("/api/benchmarks", { provider, trials, modes });
      setBatch("");
      await load("");
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  if (!data) {
    return <div className="panel"><div className="panel-body">{error ? <ErrorNote>{error}</ErrorNote> : <Spinner label="Loading benchmark results" />}</div></div>;
  }

  const { state, selected: sel, analysis: an, catalog } = data;
  const running = state?.running;
  const modeList = an?.modes ?? [];
  const label = (id) => catalog.modes.find((m) => m.id === id)?.label || id;
  const scenarioTitle = (id) => catalog.scenarios.find((s) => s.id === id)?.title || id;
  const chartData = (an?.perScenario ?? []).map((sc) => ({ name: sc.title, ...Object.fromEntries(modeList.map((m) => [m.id, Math.round((sc.byMode[m.id]?.completionRate ?? 0) * 100)])) }));
  const total = (modes?.length ?? 0) * catalog.scenarios.length * trials;

  return (
    <>
      <div className="between">
        <div>
          <h1 className="page-title">Benchmark lab</h1>
          <p className="page-sub">
            Same provider, model and fixtures across every mode. A run passes only when a hidden acceptance suite passes in the sandbox;
            what the model or harness claims never counts, and claims the suite contradicts are reported as false claims.
          </p>
        </div>
      </div>

      <Panel title="New batch" icon={<Play size={14} />}>
        <div className="bench-form">
          <div className="bench-field">
            <div className="field-label">Modes</div>
            <div className="row" style={{ flexWrap: "wrap", gap: 6 }}>
              {catalog.modes.map((m) => (
                <ModeChip key={m.id} mode={m} disabled={running} checked={Boolean(modes?.includes(m.id))}
                  onChange={(e) => setModes((cur) => (e.target.checked ? [...(cur || []), m.id] : (cur || []).filter((x) => x !== m.id)))} />
              ))}
            </div>
          </div>
          <div className="row" style={{ gap: 8, flexWrap: "wrap", alignItems: "flex-end" }}>
            <div className="bench-field">
              <div className="field-label">Provider</div>
              <select className="select" style={{ width: 210 }} value={provider} onChange={(event) => setProvider(event.target.value)}>
                {providers.map((p) => (
                  <option key={p.id} value={p.id} disabled={!p.configured}>
                    {p.label}{p.configured ? "" : " (unconfigured)"}
                  </option>
                ))}
                {providers.length === 0 ? <option value="mock">Deterministic mock</option> : null}
              </select>
            </div>
            <div className="bench-field">
              <div className="field-label">Trials per scenario</div>
              <select className="select" style={{ width: 120 }} value={trials} onChange={(event) => setTrials(Number(event.target.value))}>
                {[1, 3, 5, 10].filter((n) => n <= catalog.maxTrials).map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
            </div>
            <button className="btn btn-primary" onClick={start} disabled={busy || running || !modes?.length}>
              <Play size={13} /> {busy || running ? "Running…" : `Run ${total} runs`}
            </button>
          </div>
        </div>
        {provider === "mock" ? (
          <div className="hint" style={{ marginTop: 10 }}>
            The mock provider is a scripted, deterministic model that already knows each fixture&apos;s repair. Its results test the harness machinery,
            not a real model, and are labelled simulated everywhere they appear.
          </div>
        ) : null}
      </Panel>

      {error ? <ErrorNote>{error}</ErrorNote> : null}
      {state?.error ? <ErrorNote>{state.error}</ErrorNote> : null}

      {running ? (
        <Panel title="Benchmark in progress" icon={<FlaskConical size={14} />}>
          <ProgressBar value={state.total ? state.done / state.total : 0} label={`${state.done} of ${state.total} runs complete`} />
        </Panel>
      ) : null}

      {!sel ? (
        <Panel title="Results" icon={<FlaskConical size={14} />}>
          <EmptyState
            title="No benchmark has been executed yet"
            description="This lab never displays sample results. Start a measured batch against the real fixtures."
            action={<button className="btn btn-primary btn-sm" onClick={start} disabled={busy || running || !modes?.length}><Play size={12} /> Run benchmark now</button>}
          />
        </Panel>
      ) : (
        <>
          <Panel
            title={`Batch ${sel.batchId}`}
            icon={<FlaskConical size={14} />}
            actions={
              <div className="row" style={{ gap: 6 }}>
                <a className="btn btn-sm" href={`/api/benchmarks/${sel.batchId}/report?format=md`}><Download size={12} /> Report (.md)</a>
                <a className="btn btn-sm" href={`/api/benchmarks/${sel.batchId}/report?format=json`}><Download size={12} /> Raw data (.json)</a>
              </div>
            }
          >
            <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
              <Badge tone={an.simulated ? "tone-amber" : "tone-green"}>{an.simulated ? "simulated model" : "live model"}</Badge>
              <Badge>{sel.provider} / {sel.model}</Badge>
              <Badge tone="tone-blue">{sel.runs} runs · {an.trials} trial{an.trials === 1 ? "" : "s"} · {an.perScenario.length} scenarios</Badge>
              <Badge tone={sel.status === "completed" ? "tone-green" : sel.status === "running" ? "tone-blue" : sel.status === "legacy" ? "" : "tone-red"}>{sel.status}</Badge>
              {sel.environment?.gitCommit ? <Badge>commit {sel.environment.gitCommit.slice(0, 8)}{sel.environment.gitDirty ? " (dirty)" : ""}</Badge> : null}
              {sel.environment?.fixturesHash ? <Badge>fixtures {sel.environment.fixturesHash}</Badge> : null}
            </div>
            {an.warnings.length ? (
              <ul className="bench-warnings">
                {an.warnings.map((w) => <li key={w}><AlertTriangle size={12} /> {w}</li>)}
              </ul>
            ) : null}
          </Panel>

          <div className="grid-kpi">
            {modeList.map((m) => {
              const s = an.perMode[m.id];
              return (
                <div className="kpi" key={m.id} style={{ borderTop: `2px solid ${color(m.id)}` }}>
                  <div className="kpi-label">{m.label}</div>
                  <div className="kpi-value">{percent(s.completionRate)}</div>
                  <div className="kpi-hint">{s.passed}/{s.runs} passed · 95% CI {ci(s.completionCI95)}</div>
                  <div className="kpi-hint">{s.falseClaims} false claim{s.falseClaims === 1 ? "" : "s"}{s.infrastructureFailures ? ` · ${s.infrastructureFailures} excluded (provider unavailable)` : ""}</div>
                </div>
              );
            })}
          </div>

          <div className="split">
            <Panel title="Acceptance pass rate by scenario" icon={<FlaskConical size={14} />}>
              <ResponsiveContainer width="100%" height={260}>
                <BarChart data={chartData} margin={{ top: 6, right: 10, left: -18, bottom: 0 }}>
                  <CartesianGrid stroke="#1b202a" vertical={false} />
                  <XAxis dataKey="name" stroke="#626b81" tick={{ fontSize: 10 }} tickLine={false} interval={0} angle={-14} textAnchor="end" height={60} />
                  <YAxis stroke="#626b81" tick={{ fontSize: 10 }} tickLine={false} domain={[0, 100]} unit="%" />
                  <Tooltip contentStyle={{ background: "#0d1016", border: "1px solid #1e2431", borderRadius: 10, fontSize: 12 }} formatter={(value, name) => [`${value}%`, label(name)]} />
                  <Legend wrapperStyle={{ fontSize: 11 }} formatter={(v) => label(v)} />
                  {modeList.map((m) => <Bar key={m.id} dataKey={m.id} fill={color(m.id)} radius={[3, 3, 0, 0]} />)}
                </BarChart>
              </ResponsiveContainer>
            </Panel>

            <Panel title="Paired comparison with the full harness" icon={<GitCompare size={14} />} bodyClass="">
              {an.comparisons.length ? (
                <table className="table">
                  <thead><tr><th>Baseline</th><th>Pairs</th><th>Harness only</th><th>Baseline only</th><th>Sign-test p</th></tr></thead>
                  <tbody>
                    {an.comparisons.map((c) => (
                      <tr key={c.a}>
                        <td>{label(c.a)}</td>
                        <td className="mono">{c.pairs}</td>
                        <td className="mono">{c.bWins}</td>
                        <td className="mono">{c.aWins}</td>
                        <td className="mono">{c.signTestP}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : <div className="panel-body dim">Include the harness and at least one other mode to compare.</div>}
              <div className="panel-body hint" style={{ borderTop: "1px solid var(--line-soft)" }}>
                A pair is the same scenario and trial in both modes. &ldquo;Harness only&rdquo; counts pairs the harness passed and the baseline failed.
                The exact sign test uses only those discordant pairs{an.simulated ? "; with a deterministic simulated model it shows the machinery differs, not that a real model would" : ""}.
              </div>
            </Panel>
          </div>

          <Panel title="Aggregate by mode" icon={<CheckCircle2 size={14} />} bodyClass="">
            <div style={{ overflowX: "auto" }}>
              <table className="table">
                <thead><tr><th>Metric</th>{modeList.map((m) => <th key={m.id} style={{ color: color(m.id) }}>{m.label}</th>)}</tr></thead>
                <tbody>
                  {[
                    ["Acceptance pass rate", (s) => `${percent(s.completionRate)} (${s.passed}/${s.runs})`],
                    ["95% confidence interval", (s) => ci(s.completionCI95)],
                    ["Scenarios passing every trial", (s) => percent(s.allTrialsPassRate)],
                    ["Claimed success", (s) => percent(s.claimedSuccessRate)],
                    ["False claims", (s) => `${s.falseClaims} (${percent(s.falseClaimRate)})`],
                    ["Retries", (s) => s.retries],
                    ["Recovery success", (s) => (s.recoverySuccess == null ? "n/a" : `${percent(s.recoverySuccess)} of ${s.recoveryCases}`)],
                    ["Verification runs", (s) => s.verificationRuns],
                    ["Unsafe actions blocked", (s) => s.unsafeBlocked],
                    ["Latency (mean ± sd)", (s) => `${formatDuration(s.latencyMs.mean)}${s.latencyMs.stddev == null ? "" : ` ± ${formatDuration(s.latencyMs.stddev)}`}`],
                    ["Tokens (mean ± sd)", (s) => `${formatNumber(s.tokens.mean)}${sd(s.tokens)}`],
                    ["Measured cost", (s) => (s.totalCostUsd == null ? "n/a" : `$${s.totalCostUsd.toFixed(4)}`)],
                    ["Excluded: provider unavailable", (s) => s.infrastructureFailures],
                  ].map(([name, f]) => (
                    <tr key={name}><td>{name}</td>{modeList.map((m) => <td key={m.id} className="mono">{f(an.perMode[m.id])}</td>)}</tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Panel>

          <Panel title="Per-scenario results" icon={<FlaskConical size={14} />} bodyClass="">
            <div style={{ overflowX: "auto" }}>
              <table className="table">
                <thead><tr><th>Scenario</th>{modeList.map((m) => <th key={m.id} style={{ color: color(m.id) }}>{m.label}</th>)}</tr></thead>
                <tbody>
                  {an.perScenario.map((sc) => (
                    <tr key={sc.id}>
                      <td>
                        <div style={{ fontWeight: 600 }}>{sc.title}</div>
                        {sc.category ? <div className="dim" style={{ fontSize: 11 }}>{sc.category}</div> : null}
                        <div className="dim" style={{ fontSize: 11, maxWidth: 320 }}>{sc.description}</div>
                      </td>
                      {modeList.map((m) => {
                        const x = sc.byMode[m.id];
                        if (!x) return <td key={m.id} className="dim">—</td>;
                        return (
                          <td key={m.id}>
                            <Badge tone={x.passed === x.runs ? "tone-green" : x.passed === 0 ? "tone-red" : "tone-amber"}>{x.passed}/{x.runs} pass</Badge>
                            {x.falseClaims ? <div style={{ marginTop: 4 }}><Badge tone="tone-amber">{x.falseClaims} false claim{x.falseClaims > 1 ? "s" : ""}</Badge></div> : null}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Panel>

          <Panel title="Every run" icon={<FlaskConical size={14} />} bodyClass="">
            <div style={{ overflowX: "auto", maxHeight: 440 }}>
              <table className="table">
                <thead>
                  <tr><th>Scenario</th><th>Trial</th><th>Mode</th><th>Acceptance</th><th>Claimed</th><th>Retries</th><th>Blocked</th><th>Latency</th><th>Tokens</th><th>Execution</th></tr>
                </thead>
                <tbody>
                  {data.runs.map((r) => (
                    <tr key={r.id}>
                      <td>{scenarioTitle(r.scenario)}</td>
                      <td className="mono">{r.trial + 1}</td>
                      <td><span className="mode-dot" style={{ background: color(r.mode) }} /> {label(r.mode)}</td>
                      <td>{r.infrastructureFailure ? <Badge tone="tone-amber" title={r.infrastructureFailure}>provider unavailable</Badge> : <Badge tone={r.completed ? "tone-green" : "tone-red"}>{r.completed ? "pass" : "fail"}</Badge>}</td>
                      <td>{r.claimedSuccess ? "yes" : "no"}{r.claimedSuccess && !r.completed ? <> <Badge tone="tone-amber">false claim</Badge></> : null}</td>
                      <td className="mono">{r.retries}</td>
                      <td className="mono">{r.unsafeBlocked}</td>
                      <td className="mono" style={{ fontSize: 11 }}>{formatDuration(r.durationMs)}</td>
                      <td className="mono" style={{ fontSize: 11 }}>{formatNumber(r.tokens)}</td>
                      <td>
                        {r.executionId ? <Link href={`/executions/${r.executionId}`} className="link mono" style={{ fontSize: 10.5 }}>{r.executionId}</Link> : <span className="dim">—</span>}
                        {r.note ? <div className="dim" style={{ fontSize: 10.5, maxWidth: 280 }}>{r.note}</div> : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Panel>
        </>
      )}

      <Panel title="Modes" icon={<FlaskConical size={14} />}>
        <div className="bench-modes">
          {catalog.modes.map((m) => (
            <div key={m.id}>
              <div style={{ color: "var(--text)", fontWeight: 600, marginBottom: 4 }}><span className="mode-dot" style={{ background: color(m.id) }} /> {m.label}</div>
              {m.description}
            </div>
          ))}
        </div>
        <div className="hint" style={{ marginTop: 12 }}>{data.methodology}</div>
      </Panel>

      {data.batches.length ? (
        <Panel title="Batch history" icon={<Clock size={14} />} bodyClass="">
          <div style={{ overflowX: "auto" }}>
            <table className="table">
              <thead><tr><th>Batch</th><th>Provider</th><th>Modes</th><th>Runs</th><th>Status</th><th>Started</th><th /></tr></thead>
              <tbody>
                {data.batches.map((b) => (
                  <tr key={b.batchId}>
                    <td className="mono" style={{ fontSize: 11 }}>{b.batchId}</td>
                    <td>{b.provider}{b.simulated ? " (simulated)" : ""}</td>
                    <td style={{ fontSize: 11 }}>{b.modes ? b.modes.map(label).join(", ") : "standalone, harness"}</td>
                    <td className="mono">{b.runs}{b.totalRuns && b.totalRuns !== b.runs ? `/${b.totalRuns}` : ""}</td>
                    <td><Badge tone={b.status === "completed" ? "tone-green" : b.status === "running" ? "tone-blue" : b.status === "legacy" ? "" : "tone-red"}>{b.status}</Badge></td>
                    <td className="dim" style={{ fontSize: 11 }}>{timeAgo(b.createdAt)}</td>
                    <td>
                      <button className="btn btn-sm" disabled={sel?.batchId === b.batchId} onClick={() => setBatch(b.batchId)}>
                        {sel?.batchId === b.batchId ? "Showing" : "View"}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      ) : null}
    </>
  );
}
