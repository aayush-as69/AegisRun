"use client";

import { AlertTriangle, Bot, CheckCircle2, Clock, FlaskConical, Play, ShieldAlert, XCircle } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { Bar, BarChart, CartesianGrid, Cell, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Badge, EmptyState, ErrorNote, Panel, ProgressBar, Spinner } from "@/components/ui";
import { formatDuration, formatNumber, percent, timeAgo } from "@/lib/format";
import { getJson, postJson } from "@/lib/client";

function MetricRow({ label, standalone, harness, format = (value) => value }) {
  return (
    <tr>
      <td>{label}</td>
      <td className="mono">{format(standalone)}</td>
      <td className="mono">{format(harness)}</td>
    </tr>
  );
}

export default function BenchmarkLab() {
  const [data, setData] = useState(null);
  const [providers, setProviders] = useState([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [provider, setProvider] = useState("mock");
  const [repeats, setRepeats] = useState(3);
  const [batch, setBatch] = useState("");

  async function load(selected = batch) {
    try {
      const payload = await getJson(`/api/benchmarks${selected ? `?batch=${selected}` : ""}`);
      setData(payload);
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
      await postJson("/api/benchmarks", { provider, repeats });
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

  const state = data.state;
  const overall = data.overall;
  const sel = data.selected;
  const H = overall?.harness;
  const S = overall?.standalone;
  const chartData = data.scenarios.map((sc) => ({
    name: sc.title,
    Standalone: Math.round((sc.standalone?.completionRate ?? 0) * 100),
    Harness: Math.round((sc.harness?.completionRate ?? 0) * 100),
  }));
  const running = state?.running;

  return (
    <>
      <div className="between">
        <div>
          <h1 className="page-title">Benchmark lab</h1>
          <p className="page-sub">
            Same provider, same model, same fixtures, two execution paths. Standalone is one prompt and one response with edits applied
            once. Harness is the full control loop. Success means hidden acceptance tests pass in the sandbox, so a model&apos;s claim of
            success never counts, and claims that acceptance contradicts are reported as the false-success rate.
          </p>
        </div>
        <div className="row">
          <select className="select" style={{ width: 210 }} value={provider} onChange={(event) => setProvider(event.target.value)}>
            {providers.map((p) => (
              <option key={p.id} value={p.id} disabled={!p.configured}>
                {p.label}{p.configured ? "" : " (unconfigured)"}
              </option>
            ))}
            {providers.length === 0 ? <option value="mock">Deterministic mock</option> : null}
          </select>
          <select className="select" style={{ width: 140 }} value={repeats} onChange={(event) => setRepeats(Number(event.target.value))}>
            <option value={1}>1 repeat</option>
            <option value={3}>3 repeats</option>
            <option value={5}>5 repeats</option>
          </select>
          <button className="btn btn-primary" onClick={start} disabled={busy || running}>
            <Play size={13} /> {busy || running ? "Running…" : "Run benchmark"}
          </button>
        </div>
      </div>

      {error ? <ErrorNote>{error}</ErrorNote> : null}
      {state?.error ? <ErrorNote>{state.error}</ErrorNote> : null}

      {running ? (
        <Panel title="Benchmark in progress" icon={<FlaskConical size={14} />}>
          <ProgressBar value={state.total ? state.done / state.total : 0} label={`${state.done} of ${state.total} runs complete`} />
        </Panel>
      ) : null}

      <Panel title="Methodology" icon={<FlaskConical size={14} />}>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(230px, 1fr))", gap: 14, fontSize: 12.5, lineHeight: 1.6, color: "var(--muted)" }}>
          <div>
            <div style={{ color: "var(--text)", fontWeight: 600, marginBottom: 4 }}>Mode A · Standalone LLM</div>
            One prompt, one response. No inspection, permissions, verification, recovery or memory. Edits are applied once.
          </div>
          <div>
            <div style={{ color: "var(--text)", fontWeight: 600, marginBottom: 4 }}>Mode B · AegisRun harness</div>
            Baseline tests, diagnosis from live output, sandboxed edits, permission gates, retry policy, independent verification,
            evidence report and a hash-chained audit.
          </div>
          <div>
            <div style={{ color: "var(--text)", fontWeight: 600, marginBottom: 4 }}>Strict completion</div>
            A scenario passes only when a hidden acceptance suite the agent never sees passes in the resulting workspace. Each scenario
            is repeated to expose variance.
          </div>
        </div>
        <div className="row" style={{ marginTop: 14, gap: 8 }}>
          <Badge tone="tone-violet">measured, not illustrative</Badge>
          {sel ? <Badge tone={sel.simulated ? "tone-amber" : "tone-green"}>{sel.simulated ? "simulated model: measures the harness, not model quality" : "live model"}</Badge> : null}
          <Badge tone="tone-blue">{data.scenarios.length} scenarios</Badge>
        </div>
      </Panel>

      {!sel ? (
        <Panel title="Results" icon={<FlaskConical size={14} />}>
          <EmptyState
            title="No benchmark has been executed yet"
            description="This lab never displays fabricated sample results. Start a measured run against the real fixtures."
            action={<button className="btn btn-primary btn-sm" onClick={start} disabled={busy || running}><Play size={12} /> Run benchmark now</button>}
          />
        </Panel>
      ) : (
        <>
          <div className="grid-kpi">
            <div className="kpi">
              <div className="kpi-label"><FlaskConical size={12} /> batch</div>
              <div className="kpi-value" style={{ fontSize: 14 }}>{sel.runs} runs</div>
              <div className="kpi-hint mono">{sel.batchId} · {sel.provider}</div>
            </div>
            <div className="kpi">
              <div className="kpi-label"><CheckCircle2 size={12} /> harness completion</div>
              <div className="kpi-value" style={{ color: "var(--green)" }}>{percent(H?.completionRate)}</div>
              <div className="kpi-hint">{H?.runs ?? 0} runs, hidden acceptance suites</div>
            </div>
            <div className="kpi">
              <div className="kpi-label"><XCircle size={12} /> standalone completion</div>
              <div className="kpi-value" style={{ color: "var(--red)" }}>{percent(S?.completionRate)}</div>
              <div className="kpi-hint">single-shot, no verification</div>
            </div>
            <div className="kpi">
              <div className="kpi-label"><AlertTriangle size={12} /> false-success rate</div>
              <div className="kpi-value" style={{ fontSize: 20 }}>
                <span style={{ color: "var(--green)" }}>{percent(H?.falseClaimRate)}</span> <span className="dim" style={{ fontSize: 12 }}>vs</span> <span style={{ color: "var(--red)" }}>{percent(S?.falseClaimRate)}</span>
              </div>
              <div className="kpi-hint">claimed success, acceptance failed</div>
            </div>
            <div className="kpi">
              <div className="kpi-label"><ShieldAlert size={12} /> unsafe blocked</div>
              <div className="kpi-value">{H?.unsafeBlocked ?? 0}</div>
              <div className="kpi-hint">denied by the permission engine</div>
            </div>
            <div className="kpi">
              <div className="kpi-label"><Clock size={12} /> avg harness latency</div>
              <div className="kpi-value" style={{ fontSize: 18 }}>{formatDuration(H?.avgLatencyMs)}</div>
              <div className="kpi-hint">standalone {formatDuration(S?.avgLatencyMs)}</div>
            </div>
            <div className="kpi">
              <div className="kpi-label"><Bot size={12} /> avg tokens</div>
              <div className="kpi-value" style={{ fontSize: 18 }}>{formatNumber(H?.avgTokens)}</div>
              <div className="kpi-hint">standalone {formatNumber(S?.avgTokens)}</div>
            </div>
          </div>

          <div className="split">
            <Panel title="Completion by scenario" icon={<FlaskConical size={14} />}>
              <ResponsiveContainer width="100%" height={240}>
                <BarChart data={chartData} margin={{ top: 6, right: 10, left: -18, bottom: 0 }}>
                  <CartesianGrid stroke="#1b202a" vertical={false} />
                  <XAxis dataKey="name" stroke="#626b81" tick={{ fontSize: 10 }} tickLine={false} interval={0} angle={-12} textAnchor="end" height={54} />
                  <YAxis stroke="#626b81" tick={{ fontSize: 10 }} tickLine={false} domain={[0, 100]} />
                  <Tooltip contentStyle={{ background: "#0d1016", border: "1px solid #1e2431", borderRadius: 10, fontSize: 12 }} formatter={(value) => [`${value}%`, "acceptance pass rate"]} />
                  <Legend wrapperStyle={{ fontSize: 11 }} />
                  <Bar dataKey="Standalone" fill="#ff6070" radius={[4, 4, 0, 0]} />
                  <Bar dataKey="Harness" fill="#6d7dff" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </Panel>

            <Panel title="Aggregate comparison" icon={<CheckCircle2 size={14} />} bodyClass="">
              <table className="table">
                <thead><tr><th>Metric</th><th>Standalone</th><th>Harness</th></tr></thead>
                <tbody>
                  <MetricRow label="Completion rate" standalone={percent(S?.completionRate)} harness={percent(H?.completionRate)} />
                  <MetricRow label="Claimed-success rate" standalone={percent(S?.claimedSuccessRate)} harness={percent(H?.claimedSuccessRate)} />
                  <MetricRow label="False-success rate" standalone={percent(S?.falseClaimRate)} harness={percent(H?.falseClaimRate)} />
                  <MetricRow label="Retries" standalone={S?.retries ?? 0} harness={H?.retries ?? 0} />
                  <MetricRow label="Recovery success" standalone={S?.recoverySuccess == null ? "n/a" : percent(S.recoverySuccess)} harness={H?.recoverySuccess == null ? "n/a" : percent(H.recoverySuccess)} />
                  <MetricRow label="Tool failures observed" standalone={S?.toolFailures ?? 0} harness={H?.toolFailures ?? 0} />
                  <MetricRow label="Verification runs" standalone={S?.verificationRuns ?? 0} harness={H?.verificationRuns ?? 0} />
                  <MetricRow label="Unsafe actions blocked" standalone={S?.unsafeBlocked ?? 0} harness={H?.unsafeBlocked ?? 0} />
                  <MetricRow label="Average latency" standalone={formatDuration(S?.avgLatencyMs)} harness={formatDuration(H?.avgLatencyMs)} />
                  <MetricRow label="Average tokens" standalone={formatNumber(S?.avgTokens)} harness={formatNumber(H?.avgTokens)} />
                  <MetricRow label="Measured cost" standalone={S?.totalCostUsd == null ? "n/a" : `$${S.totalCostUsd.toFixed(4)}`} harness={H?.totalCostUsd == null ? "n/a" : `$${H.totalCostUsd.toFixed(4)}`} />
                </tbody>
              </table>
              <div className="panel-body" style={{ borderTop: "1px solid var(--line-soft)" }}>
                <div className="hint">{data.methodology}</div>
                {sel.simulated ? (
                  <div className="hint" style={{ marginTop: 6 }}>
                    The deterministic mock model measures the harness machinery (verification, recovery, blocking), not the quality of a real LLM. Cost is n/a
                    for the mock; configure a live provider to measure tokens and cost.
                  </div>
                ) : null}
              </div>
            </Panel>
          </div>

          <Panel title="Per-scenario results" icon={<FlaskConical size={14} />} bodyClass="">
            <div style={{ overflowX: "auto" }}>
              <table className="table">
                <thead>
                  <tr>
                    <th>Scenario</th>
                    <th>Mode</th>
                    <th>Acceptance</th>
                    <th>Claimed</th>
                    <th>Retries</th>
                    <th>Tool fails</th>
                    <th>Blocked</th>
                    <th>Latency</th>
                    <th>Tokens</th>
                    <th>Execution</th>
                  </tr>
                </thead>
                <tbody>
                  {data.scenarios.flatMap((sc) =>
                    sc.runs.map((r) => (
                      <tr key={r.id}>
                        <td>
                          <div style={{ fontWeight: 600 }}>{sc.title}</div>
                          <div className="dim" style={{ fontSize: 11, maxWidth: 260 }}>{sc.description}</div>
                        </td>
                        <td><Badge tone={r.mode === "harness" ? "tone-blue" : ""}>{r.mode}</Badge></td>
                        <td><Badge tone={r.completed ? "tone-green" : "tone-red"}>{r.completed ? "pass" : "fail"}</Badge></td>
                        <td>
                          {r.claimedSuccess ? "yes" : "no"}
                          {r.claimedSuccess && !r.completed ? <Badge tone="tone-amber">false claim</Badge> : null}
                        </td>
                        <td className="mono">{r.retries}</td>
                        <td className="mono">{r.toolFailures}</td>
                        <td className="mono">{r.unsafeBlocked}</td>
                        <td className="mono" style={{ fontSize: 11 }}>{formatDuration(r.durationMs)}</td>
                        <td className="mono" style={{ fontSize: 11 }}>{formatNumber(r.tokens)}</td>
                        <td>
                          {r.executionId ? <Link href={`/executions/${r.executionId}`} className="link mono" style={{ fontSize: 10.5 }}>{r.executionId}</Link> : <span className="dim">—</span>}
                          {r.details?.note ? <div className="dim" style={{ fontSize: 10.5 }}>{r.details.note}</div> : null}
                          {r.details?.compactions ? <div className="dim" style={{ fontSize: 10.5 }}>{r.details.compactions} context compaction(s)</div> : null}
                        </td>
                      </tr>
                    )),
                  )}
                </tbody>
              </table>
            </div>
          </Panel>

          <Panel title="Batch history" icon={<Clock size={14} />} bodyClass="">
            <table className="table">
              <thead><tr><th>Batch</th><th>Provider</th><th>Model</th><th>Runs</th><th>Started</th><th /></tr></thead>
              <tbody>
                {data.batches.map((b) => (
                  <tr key={b.batchId}>
                    <td className="mono" style={{ fontSize: 11 }}>{b.batchId}</td>
                    <td>{b.provider}{b.simulated ? " (simulated)" : ""}</td>
                    <td className="mono dim" style={{ fontSize: 11 }}>{b.model}</td>
                    <td className="mono">{b.runs}</td>
                    <td className="dim" style={{ fontSize: 11 }}>{timeAgo(b.createdAt)}</td>
                    <td>
                      <button className="btn btn-sm" disabled={sel.batchId === b.batchId} onClick={() => setBatch(b.batchId)}>
                        {sel.batchId === b.batchId ? "Showing" : "View"}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Panel>
        </>
      )}
    </>
  );
}
