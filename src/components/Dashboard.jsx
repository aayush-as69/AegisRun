"use client";

import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Bot,
  CheckCircle2,
  Clock,
  FlaskConical,
  Gauge,
  Play,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Terminal,
  XCircle,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import {
  Area,
  AreaChart,
  CartesianGrid,
  Cell,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Badge, EmptyState, ErrorNote, ExecutionRow, Panel, ProgressBar, Spinner, StatCard } from "@/components/ui";
import { formatDuration, formatNumber, percent, timeAgo } from "@/lib/format";
import { getJson, postJson } from "@/lib/client";

const CHART_COLORS = ["#6d7dff", "#a071ff", "#3ad6a4", "#ffb648", "#4cc9f0", "#ff6070", "#8b93a7"];

const QUICK_TASKS = [
  "Inspect this repository, identify all relevant failures, determine their root causes, implement safe fixes, run the test suite, and produce a final report.",
  "Inspect this repository and explain why its tests fail. Do not modify any files; report root causes with evidence.",
];

export default function Dashboard() {
  const router = useRouter();
  const [data, setData] = useState(null);
  const [task, setTask] = useState(QUICK_TASKS[0]);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");

  async function load() {
    try {
      const payload = await getJson("/api/metrics");
      setData(payload);
      setError("");
    } catch (err) {
      setError(err.message);
    }
  }

  useEffect(() => {
    load();
    const timer = setInterval(load, 6000);
    return () => clearInterval(timer);
  }, []);

  async function quickStart() {
    setBusy("task");
    setError("");
    try {
      const payload = await postJson("/api/executions", {
        task,
        mode: "assisted",
        profile: "standard",
        workspace: "demo-repo",
        provider: "mock",
        retryLimit: 4,
        tokenBudget: 12000,
      });
      router.push(`/executions/${payload.execution.id}`);
    } catch (err) {
      setError(err.message);
      setBusy("");
    }
  }

  async function runDemo(workflow) {
    setBusy(workflow);
    setError("");
    try {
      const payload = await postJson("/api/demo", { workflow });
      router.push(`/executions/${payload.execution.id}`);
    } catch (err) {
      setError(err.message);
      setBusy("");
    }
  }

  if (!data) {
    return (
      <div className="panel">
        <div className="panel-body">{error ? <ErrorNote>{error}</ErrorNote> : <Spinner label="Loading harness telemetry" />}</div>
      </div>
    );
  }

  const { metrics, adapters } = data;
  const totals = metrics.totals;
  const recoveredCount = Math.round((totals.recoveryRate || 0) * (totals.recoveryCases || 0));
  const benchmark = metrics.benchmark;
  const sandbox = metrics.sandbox;
  const providerMode = (a) => (a.simulated ? "mock" : a.configured ? "live" : "unconfigured");

  return (
    <>
      <div className="between">
        <div>
          <h1 className="page-title">Execution control plane</h1>
          <p className="page-sub">
            AegisRun plans, sandboxes, verifies and audits autonomous developer workflows. Every success claim is backed by an
            exit code from a deterministic validator — never by a model&apos;s opinion.
          </p>
        </div>
        <div className="row">
          <button className="btn" onClick={() => runDemo("repo")} disabled={Boolean(busy)}>
            <Play size={13} /> {busy === "repo" ? "Starting…" : "Run diagnosis demo"}
          </button>
          <button className="btn" onClick={() => runDemo("approval")} disabled={Boolean(busy)}>
            <ShieldCheck size={13} /> {busy === "approval" ? "Starting…" : "Approval-gated demo"}
          </button>
          <button className="btn" onClick={() => runDemo("intel")} disabled={Boolean(busy)}>
            <Sparkles size={13} /> {busy === "intel" ? "Starting…" : "Crustdata + Olostep demo"}
          </button>
        </div>
      </div>

      {error ? <ErrorNote>{error}</ErrorNote> : null}

      <div className="grid-kpi">
        <StatCard label="Total executions" value={formatNumber(totals.executions)} hint={`${totals.running} in flight`} icon={<Activity size={12} />} />
        <StatCard label="Verified successes" value={formatNumber(totals.completed)} hint="independent validators passed" icon={<CheckCircle2 size={12} />} tone="var(--green)" />
        <StatCard label="Failed" value={formatNumber(totals.failed)} hint="validation or planning failure" icon={<XCircle size={12} />} tone="var(--red)" />
        <StatCard label="Avg completion" value={formatDuration(totals.avgCompletionMs)} hint="start → terminal state" icon={<Clock size={12} />} />
        <StatCard label="Recovery rate" value={percent(totals.recoveryRate)} hint={`${recoveredCount} of ${totals.recoveryCases || 0} retried runs recovered`} icon={<RotateCcw size={12} />} tone="#c9a6ff" />
        <StatCard label="Verification runs" value={formatNumber(totals.verificationRuns)} hint="exit codes recorded" icon={<ShieldCheck size={12} />} />
        <StatCard label="Pending approvals" value={formatNumber(totals.pendingApprovals)} hint="human-gated operations" icon={<AlertTriangle size={12} />} tone={totals.pendingApprovals ? "var(--amber)" : undefined} />
        <StatCard label="Tokens consumed" value={formatNumber(totals.tokensUsed)} hint="provider-reported or estimated" icon={<Gauge size={12} />} />
        {sandbox ? (
          <StatCard
            label="Sandbox"
            value={sandbox.isolatedExecution ? "Isolated" : "Degraded"}
            hint={`${sandbox.backend} · net ${sandbox.networkIsolation}`}
            icon={<ShieldCheck size={12} />}
            tone={sandbox.isolatedExecution ? "var(--green)" : "var(--amber)"}
          />
        ) : null}
      </div>

      <div className="split">
        <Panel title="Quick start" icon={<Terminal size={14} />} actions={<Link href="/new" className="btn btn-sm">Advanced setup <ArrowRight size={12} /></Link>}>
          <div className="field">
            <label className="label" htmlFor="quick-task">Developer task</label>
            <textarea id="quick-task" className="textarea" value={task} onChange={(event) => setTask(event.target.value)} />
            <div className="row" style={{ justifyContent: "space-between" }}>
              <div className="tag-list">
                {QUICK_TASKS.map((preset, index) => (
                  <button key={preset.slice(0, 24)} className="btn btn-sm" onClick={() => setTask(preset)}>
                    Preset {index + 1}
                  </button>
                ))}
              </div>
              <button className="btn btn-primary" onClick={quickStart} disabled={busy === "task" || task.trim().length < 12}>
                <Play size={13} /> {busy === "task" ? "Launching…" : "Plan & execute"}
              </button>
            </div>
            <p className="hint">
              Assisted mode + standard profile: every file modification pauses for explicit, hash-bound approval. The demo workspace is
              a real Python repository with intentional defects; success is decided by pytest exit codes, not by the model.
            </p>
          </div>
        </Panel>

        <Panel title="Execution outcomes (7 days)" icon={<Activity size={14} />}>
          {metrics.chart.some((day) => day.completed + day.failed + day.running > 0) ? (
            <ResponsiveContainer width="100%" height={210}>
              <AreaChart data={metrics.chart} margin={{ top: 4, right: 8, left: -22, bottom: 0 }}>
                <defs>
                  <linearGradient id="completedFill" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="#3ad6a4" stopOpacity={0.5} />
                    <stop offset="100%" stopColor="#3ad6a4" stopOpacity={0.02} />
                  </linearGradient>
                  <linearGradient id="failedFill" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="#ff6070" stopOpacity={0.42} />
                    <stop offset="100%" stopColor="#ff6070" stopOpacity={0.02} />
                  </linearGradient>
                </defs>
                <CartesianGrid stroke="#1b202a" vertical={false} />
                <XAxis dataKey="date" stroke="#626b81" tick={{ fontSize: 10.5 }} tickLine={false} />
                <YAxis stroke="#626b81" tick={{ fontSize: 10.5 }} tickLine={false} allowDecimals={false} />
                <Tooltip contentStyle={{ background: "#0d1016", border: "1px solid #1e2431", borderRadius: 10, fontSize: 12 }} />
                <Area type="monotone" dataKey="completed" stroke="#3ad6a4" strokeWidth={2} fill="url(#completedFill)" name="Completed" />
                <Area type="monotone" dataKey="failed" stroke="#ff6070" strokeWidth={2} fill="url(#failedFill)" name="Failed" />
              </AreaChart>
            </ResponsiveContainer>
          ) : (
            <EmptyState
              title="No measured executions yet"
              description="Charts populate from persisted execution records only. Launch a demo to generate real telemetry."
              action={<button className="btn btn-primary btn-sm" onClick={() => runDemo("repo")}><Play size={12} /> Run demo</button>}
            />
          )}
          <div className="row" style={{ marginTop: 10, gap: 14 }}>
            <span className="badge tone-green"><span className="badge-dot" /> completed</span>
            <span className="badge tone-red"><span className="badge-dot" /> failed</span>
            <span className="dim" style={{ fontSize: 11 }}>measured, not illustrative</span>
          </div>
        </Panel>
      </div>

      <div className="split">
        <Panel title="Recent executions" icon={<Activity size={14} />} actions={<Link href="/executions" className="btn btn-sm">All executions</Link>} bodyClass="">
          {metrics.recent.length === 0 ? (
            <div className="panel-body">
              <EmptyState title="No executions recorded" description="Submit a task or launch a demo workflow to populate the trace store." />
            </div>
          ) : (
            <div style={{ overflowX: "auto" }}>
              <table className="table">
                <thead>
                  <tr>
                    <th>Execution</th>
                    <th>State</th>
                    <th>Type</th>
                    <th>Risk</th>
                    <th>Retries / verif.</th>
                    <th>Created</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {metrics.recent.map((execution) => (
                    <ExecutionRow key={execution.id} execution={execution} />
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>

        <div style={{ display: "grid", gap: 16 }}>
          <Panel title="Tool usage distribution" icon={<Terminal size={14} />}>
            {metrics.toolUsage.length === 0 ? (
              <EmptyState title="No tool calls yet" description="The registry records every invocation with risk class and evidence id." />
            ) : (
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <ResponsiveContainer width="55%" height={158}>
                  <PieChart>
                    <Pie data={metrics.toolUsage} dataKey="calls" nameKey="tool" innerRadius={34} outerRadius={62} paddingAngle={2} stroke="none">
                      {metrics.toolUsage.map((entry, index) => (
                        <Cell key={entry.tool} fill={CHART_COLORS[index % CHART_COLORS.length]} />
                      ))}
                    </Pie>
                    <Tooltip contentStyle={{ background: "#0d1016", border: "1px solid #1e2431", borderRadius: 10, fontSize: 12 }} />
                  </PieChart>
                </ResponsiveContainer>
                <div style={{ display: "grid", gap: 4, flex: 1, fontSize: 11.5 }}>
                  {metrics.toolUsage.slice(0, 6).map((entry, index) => (
                    <div key={entry.tool} className="between" style={{ gap: 6 }}>
                      <span className="row" style={{ gap: 6 }}>
                        <span style={{ width: 7, height: 7, borderRadius: 9, background: CHART_COLORS[index % CHART_COLORS.length] }} />
                        <span className="mono" style={{ fontSize: 11 }}>{entry.tool}</span>
                      </span>
                      <span className="dim mono">{entry.calls}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </Panel>

          <Panel title="Failures & recovery" icon={<AlertTriangle size={14} />}>
            {metrics.failureBreakdown.length === 0 ? (
              <div className="dim" style={{ fontSize: 12 }}>No classified failures recorded. Failures are classified as tool, validation, planning, permission or infrastructure.</div>
            ) : (
              <div style={{ display: "grid", gap: 8 }}>
                {metrics.failureBreakdown.map((entry) => (
                  <div key={entry.failureType} className="between">
                    <span className="badge tone-red">{entry.failureType}</span>
                    <span className="mono">{entry.total}</span>
                  </div>
                ))}
              </div>
            )}
            <div style={{ marginTop: 14 }}>
              <ProgressBar value={totals.recoveryRate} label="Recovered executions" tone={totals.recoveryRate > 0.5 ? "ok" : "warn"} />
              <p className="hint" style={{ marginTop: 8 }}>
                {recoveredCount} execution(s) completed after at least one retry. Identical failures halt recovery to prevent retry loops.
              </p>
            </div>
          </Panel>
        </div>
      </div>

      <div className="split">
        <Panel title="Benchmark evidence" icon={<FlaskConical size={14} />} actions={<Link href="/benchmarks" className="btn btn-sm">Open lab</Link>}>
          {!benchmark ? (
            <EmptyState
              title="No benchmark runs yet"
              description="The benchmark lab runs five scenarios in standalone and harness mode, repeated, scored by hidden acceptance suites."
              action={<Link href="/benchmarks" className="btn btn-sm"><FlaskConical size={12} /> Go to benchmark lab</Link>}
            />
          ) : (
            <div style={{ display: "grid", gap: 10 }}>
              <div className="row">
                <Badge tone={benchmark.simulated ? "tone-amber" : "tone-green"}>{benchmark.simulated ? "simulated model" : "live model"}</Badge>
                <Badge tone="tone-violet">measured</Badge>
                <span className="dim" style={{ fontSize: 11.5 }}>
                  {benchmark.provider} · {benchmark.harness?.runs ?? 0} harness runs · {timeAgo(benchmark.createdAt)}
                </span>
              </div>
              <div style={{ display: "grid", gap: 8 }}>
                <div className="between">
                  <span className="subtle">Harness completion</span>
                  <span className="mono green">{percent(benchmark.harness?.completionRate)}</span>
                </div>
                <ProgressBar value={benchmark.harness?.completionRate ?? 0} tone="ok" />
                <div className="between">
                  <span className="subtle">Standalone completion</span>
                  <span className="mono red">{percent(benchmark.standalone?.completionRate)}</span>
                </div>
                <ProgressBar value={benchmark.standalone?.completionRate ?? 0} tone="warn" />
                <div className="between">
                  <span className="subtle">False-success rate (claimed ✓, acceptance ✗)</span>
                  <span className="mono">
                    <span className="green">{percent(benchmark.harness?.falseClaimRate)}</span> <span className="dim">vs</span> <span className="red">{percent(benchmark.standalone?.falseClaimRate)}</span>
                  </span>
                </div>
              </div>
            </div>
          )}
        </Panel>

        <Panel title="Integrations & providers" icon={<Bot size={14} />} actions={<Link href="/settings" className="btn btn-sm">Configure</Link>}>
          <div style={{ display: "grid", gap: 9 }}>
            {adapters.map((adapter) => (
              <div key={adapter.id} className="between">
                <div>
                  <div style={{ fontSize: 12.5, fontWeight: 600 }}>{adapter.label}</div>
                  <div className="dim" style={{ fontSize: 11 }}>{adapter.models?.[0]}</div>
                </div>
                <Badge tone={providerMode(adapter) === "live" ? "tone-green" : providerMode(adapter) === "unconfigured" ? "tone-amber" : "tone-blue"}>{providerMode(adapter)}</Badge>
              </div>
            ))}
            <div className="between" style={{ borderTop: "1px solid var(--line-soft)", paddingTop: 10 }}>
              <div>
                <div style={{ fontSize: 12.5, fontWeight: 600 }}>Crustdata / Olostep usage</div>
                <div className="dim" style={{ fontSize: 11 }}>
                  {metrics.integrationSummary.crustdata.calls} company calls ({metrics.integrationSummary.crustdata.mode}) · {metrics.integrationSummary.olostep.calls} research calls ({metrics.integrationSummary.olostep.mode})
                </div>
              </div>
              <Link href="/settings" className="btn btn-sm">Details</Link>
            </div>
          </div>
        </Panel>
      </div>
    </>
  );
}
