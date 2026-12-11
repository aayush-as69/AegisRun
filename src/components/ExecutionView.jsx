"use client";

import { Activity, AlertTriangle, ArrowLeft, Brain, CheckCircle2, Clock, Download, FileCode2, GitBranch, Play, Radio, RefreshCcw, ShieldCheck, Terminal, XCircle, Zap, Pause } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import ApprovalCard from "@/components/ApprovalCard";
import ContextInspector from "@/components/ContextInspector";
import DiffViewer from "@/components/DiffViewer";
import { Badge, EmptyState, ErrorNote, Markdown, Panel, ProgressBar, RiskBadge, Spinner, StateBadge } from "@/components/ui";
import { describeEvent } from "@/lib/describe.js";
import { formatDateTime, formatDuration, formatNumber, percent, riskTone, statusTone, timeAgo, truncateMiddle } from "@/lib/format";
import { getJson, postJson } from "@/lib/client";

const TABS = ["Timeline", "Plan", "Tool calls", "Changes", "Context", "Verification", "Recovery", "Approvals", "Report", "Audit"];

function StepIcon({ status }) {
  if (status === "COMPLETED") return <CheckCircle2 size={12} />;
  if (status === "FAILED") return <XCircle size={12} />;
  if (status === "RUNNING") return <Activity size={12} />;
  if (status === "RETRYING") return <Zap size={12} />;
  if (status === "DENIED") return <ShieldCheck size={12} />;
  return <Clock size={12} />;
}

function eventTone(type) {
  if (type.includes("failed") || type.includes("denied") || type.includes("rejected")) return "tone-red";
  if (type.includes("completed") || type.includes("passed") || type.includes("approved")) return "tone-green";
  if (type.includes("approval") || type.includes("blocked") || type.includes("retry")) return "tone-amber";
  if (type.includes("verify")) return "tone-cyan";
  return "tone-blue";
}

export default function ExecutionView({ id }) {
  const [detail, setDetail] = useState(null);
  const [error, setError] = useState("");
  const [tab, setTab] = useState("Timeline");
  const [live, setLive] = useState({ status: "CREATED", connected: false });
  const [streamEvents, setStreamEvents] = useState([]);
  const [elapsed, setElapsed] = useState(0);
  const [busy, setBusy] = useState("");
  const loadedRef = useRef(false);

  const load = useCallback(async () => {
    try {
      const payload = await getJson(`/api/executions/${id}`);
      setDetail(payload);
      loadedRef.current = true;
      setError("");
    } catch (err) {
      setError(err.message);
    }
  }, [id]);

  useEffect(() => {
    load();
    const poll = setInterval(() => {
      if (!loadedRef.current) return;
      const status = detail?.execution?.status;
      if (status && ["COMPLETED", "FAILED", "CANCELLED"].includes(status)) return;
      load();
    }, 3000);
    return () => clearInterval(poll);
  }, [load, detail?.execution?.status]);

  useEffect(() => {
    const source = new EventSource(`/api/executions/${id}/stream`);
    let reloadTimer = null;
    const scheduleReload = () => {
      clearTimeout(reloadTimer);
      reloadTimer = setTimeout(load, 250);
    };
    source.addEventListener("open", () => setLive((current) => ({ ...current, connected: true })));
    source.addEventListener("message", (event) => {
      try {
        const raw = JSON.parse(event.data);
        const parsed = { id: raw.seq, seq: raw.seq, type: raw.type, message: describeEvent(raw), payload: raw.payload, createdAt: raw.ts, hash: raw.hash };
        setStreamEvents((current) => (current.some((e) => e.id === parsed.id) ? current : [...current, parsed].slice(-250)));
        if (raw.type === "state.changed" && raw.payload?.to) setLive((current) => ({ ...current, status: raw.payload.to, connected: true }));
        if (raw.type === "execution.finished") {
          source.close();
          setLive((current) => ({ ...current, status: raw.payload?.status ?? current.status, connected: false }));
          load();
        } else scheduleReload();
      } catch {
        // ignore malformed frames
      }
    });
    source.addEventListener("error", () => {
      setLive((current) => ({ ...current, connected: false }));
    });
    return () => {
      clearTimeout(reloadTimer);
      source.close();
    };
  }, [id, load]);

  useEffect(() => {
    const timer = setInterval(() => {
      if (!detail?.execution?.startedAt) return;
      const end = detail.execution.completedAt ? new Date(detail.execution.completedAt).getTime() : Date.now();
      setElapsed(Math.max(0, end - new Date(detail.execution.startedAt).getTime()));
    }, 1000);
    return () => clearInterval(timer);
  }, [detail?.execution?.startedAt, detail?.execution?.completedAt]);

  async function cancel() {
    setBusy("cancel");
    try {
      await postJson(`/api/executions/${id}/control`, { action: "cancel" });
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  }

  async function pause() {
    setBusy("pause");
    try {
      await postJson(`/api/executions/${id}/control`, { action: "pause" });
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  }

  async function resume() {
    setBusy("resume");
    try {
      await postJson(`/api/executions/${id}/control`, { action: "resume" });
      setLive((current) => ({ ...current, status: undefined }));
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  }

  if (!detail) {
    return (
      <div className="panel">
        <div className="panel-body">{error ? <ErrorNote>{error}</ErrorNote> : <Spinner label="Loading execution trace" />}</div>
      </div>
    );
  }

  const { execution, steps, toolCalls, verifications, approvals, checkpoints, events, audit, failures = [], context } = detail;
  const pendingApprovals = approvals.filter((approval) => approval.status === "pending");
  const terminal = ["COMPLETED", "FAILED", "CANCELLED", "BUDGET_EXCEEDED"].includes(execution.status);
  const paused = execution.status === "PAUSED";
  const effectiveStatus = terminal ? execution.status : live.status ?? execution.status;
  const eventsToShow = streamEvents.length > events.length ? streamEvents : events;
  const contextUtil = execution.tokenBudget ? Math.min(1, (execution.contextTokens ?? 0) / execution.tokenBudget) : 0;
  const completedSteps = steps.filter((step) => step.status === "COMPLETED").length;
  const changes = toolCalls.filter((c) => c.status === "ok" && ["write_file", "edit_file", "delete_file", "format_file"].includes(c.tool));
  const blocked = toolCalls.filter((c) => c.status === "denied");
  const integrations = toolCalls.filter((c) => c.integration);
  const reportEvent = events.find((e) => e.type === "report.generated");

  return (
    <>
      <div className="between">
        <div>
          <Link href="/executions" className="row hint" style={{ gap: 5, marginBottom: 8 }}>
            <ArrowLeft size={12} /> all executions
          </Link>
          <h1 className="page-title" style={{ maxWidth: 900 }}>{truncateMiddle(execution.task, 150)}</h1>
          <div className="row" style={{ marginTop: 10, gap: 7 }}>
            <StateBadge status={effectiveStatus} />
            <RiskBadge risk={execution.riskLevel} />
            <Badge tone="tone-violet">{execution.mode}</Badge>
            <Badge>{execution.permissionProfile}</Badge>
            <Badge tone={execution.mockMode ? "tone-amber" : "tone-green"}>{execution.mockMode ? "mock provider" : "live provider"}</Badge>
            <Badge tone={audit.intact ? "tone-green" : "tone-red"}><ShieldCheck size={11} /> audit {audit.intact ? "intact" : "broken"}</Badge>
            <span className="dim mono" style={{ fontSize: 11 }}>{execution.id}</span>
          </div>
        </div>
        <div className="row">
          <Link href={`/api/executions/${id}/audit`} className="btn btn-sm" prefetch={false}>
            <Download size={12} /> Export audit
          </Link>
          {!terminal && !paused && execution.running ? (
            <button className="btn btn-sm" onClick={pause} disabled={busy === "pause" || execution.control === "pause_requested"} title="Checkpoint and pause at the next step boundary">
              <Pause size={12} /> {execution.control === "pause_requested" ? "Pausing at next step…" : busy === "pause" ? "Pausing…" : "Pause"}
            </button>
          ) : null}
          {!terminal && (paused || (!execution.running && !execution.queued)) ? (
            <button className="btn btn-sm" onClick={resume} disabled={busy === "resume"} title="Queue the execution; a worker resumes it from the latest checkpoint">
              <Play size={12} /> {busy === "resume" ? "Resuming…" : "Resume from checkpoint"}
            </button>
          ) : null}
          {!terminal ? (
            <button className="btn btn-danger btn-sm" onClick={cancel} disabled={busy === "cancel"}>
              <XCircle size={12} /> {busy === "cancel" ? "Stopping…" : "Cancel execution"}
            </button>
          ) : null}
          {execution.status === "WAITING_FOR_APPROVAL" ? (
            <Link href="/approvals" className="btn btn-primary btn-sm"><ShieldCheck size={12} /> Approval center</Link>
          ) : null}
        </div>
      </div>

      {error ? <ErrorNote>{error}</ErrorNote> : null}

      <div className="grid-kpi">
        <div className="kpi">
          <div className="kpi-label"><Clock size={12} /> elapsed</div>
          <div className="kpi-value">{formatDuration(elapsed)}</div>
          <div className="kpi-hint">{terminal ? "finalised" : live.connected ? "streaming live" : "polling"}</div>
        </div>
        <div className="kpi">
          <div className="kpi-label"><Activity size={12} /> steps</div>
          <div className="kpi-value">{completedSteps}/{steps.length}</div>
          <div className="kpi-hint">{execution.retries ?? 0} retries · {execution.verificationRuns ?? 0} verifications</div>
        </div>
        <div className="kpi">
          <div className="kpi-label"><Brain size={12} /> context</div>
          <div className="kpi-value">{percent(contextUtil)}</div>
          <div className="kpi-hint">{formatNumber(execution.contextTokens)} / {formatNumber(execution.tokenBudget)} tokens</div>
        </div>
        <div className="kpi">
          <div className="kpi-label"><Zap size={12} /> tokens used</div>
          <div className="kpi-value">{formatNumber(execution.tokensUsed)}</div>
          <div className="kpi-hint">{execution.mockMode ? "deterministic mock (estimated)" : "provider reported"}</div>
        </div>
        <div className="kpi">
          <div className="kpi-label"><ShieldCheck size={12} /> approvals</div>
          <div className="kpi-value">{pendingApprovals.length}</div>
          <div className="kpi-hint">{approvals.length} requested total</div>
        </div>
        <div className="kpi">
          <div className="kpi-label"><GitBranch size={12} /> provider</div>
          <div className="kpi-value" style={{ fontSize: 15 }}>{execution.provider}</div>
          <div className="kpi-hint mono">{execution.model}</div>
        </div>
      </div>

      {execution.error ? <ErrorNote>{execution.error}</ErrorNote> : null}

      <div className="split">
        <div style={{ display: "grid", gap: 16 }}>
          <Panel title="Execution trace" icon={<Activity size={14} />} bodyClass="" actions={<Badge tone={live.connected ? "tone-green" : "tone-blue"}><Radio size={11} /> {live.connected ? "SSE live" : terminal ? "final" : "polling"}</Badge>}>
            <div className="tabs" style={{ padding: "0 12px" }}>
              {TABS.map((item) => (
                <button key={item} className={`tab ${tab === item ? "active" : ""}`} onClick={() => setTab(item)}>
                  {item}
                </button>
              ))}
            </div>
            <div className="panel-body" style={{ display: "grid", gap: 12 }}>
              {tab === "Timeline" ? (
                steps.length === 0 ? (
                  <EmptyState title="Plan not generated yet" description="The orchestrator is classifying the task and validating a plan." />
                ) : (
                  <div className="timeline">
                    {steps.map((step) => (
                      <div key={step.id} className="tl-item">
                        <div className="tl-rail">
                          <div className={`tl-node ${step.status === "COMPLETED" ? "ok" : step.status === "FAILED" || step.status === "DENIED" ? "err" : step.status === "RUNNING" || step.status === "RETRYING" ? "run" : ""}`}>
                            <StepIcon status={step.status} />
                          </div>
                          <div className="tl-line" />
                        </div>
                        <div className="tl-card">
                          <div className="tl-title">
                            <span>
                              <span className="mono dim" style={{ marginRight: 7 }}>{String(step.stepIndex + 1).padStart(2, "0")}</span>
                              {step.title}
                            </span>
                            <span className="row" style={{ gap: 6 }}>
                              <RiskBadge risk={step.riskLevel} />
                              <Badge tone={step.status === "COMPLETED" ? "tone-green" : step.status === "FAILED" ? "tone-red" : step.status === "DENIED" ? "tone-amber" : "tone-blue"}>{step.status}</Badge>
                            </span>
                          </div>
                          {step.tool ? <div className="mono dim" style={{ fontSize: 11, marginTop: 5 }}>{step.tool}</div> : null}
                          {step.outputSummary ? <div className="hint" style={{ marginTop: 6 }}>{step.outputSummary}</div> : null}
                          {step.error ? <div className="red" style={{ fontSize: 11.5, marginTop: 5 }}>{step.error}</div> : null}
                          <div className="row dim" style={{ fontSize: 10.5, marginTop: 7, gap: 12 }}>
                            <span>{formatDuration(step.durationMs)}{step.durationMs === 0 && step.startedAt ? " · running" : ""}</span>
                            {step.retries ? <span>{step.retries} retries</span> : null}
                            {step.completedAt ? <span>{timeAgo(step.completedAt)}</span> : null}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )
              ) : null}

              {tab === "Plan" ? (
                execution.plan ? (
                  <div style={{ display: "grid", gap: 12 }}>
                    <div className="row">
                      <Badge tone="tone-blue">{execution.plan.taskType}</Badge>
                      <Badge>source: {execution.plan.source}</Badge>
                      <RiskBadge risk={execution.plan.risk} />
                      <span className="dim" style={{ fontSize: 11 }}>generated {timeAgo(execution.plan.generatedAt)}</span>
                    </div>
                    <div className="row">
                      {execution.plan.needsCrustdata ? <Badge tone="tone-violet">needs Crustdata</Badge> : null}
                      {execution.plan.needsOlostep ? <Badge tone="tone-violet">needs Olostep</Badge> : null}
                      {execution.plan.rejectedModelPlans ? <Badge tone="tone-amber">{execution.plan.rejectedModelPlans} model plan(s) rejected by harness</Badge> : null}
                    </div>
                    <table className="table">
                      <thead><tr><th>#</th><th>Step</th><th>Kind</th><th>Depends on</th><th>Description</th></tr></thead>
                      <tbody>
                        {execution.plan.steps.map((step) => (
                          <tr key={`${step.index}-${step.title}`}>
                            <td className="mono">{step.index + 1}</td>
                            <td>{step.title}</td>
                            <td className="mono dim" style={{ fontSize: 11 }}>{step.kind}</td>
                            <td className="mono dim" style={{ fontSize: 11 }}>{step.dependsOn?.length ? step.dependsOn.map((d) => d + 1).join(", ") : "—"}</td>
                            <td className="hint" style={{ maxWidth: 380 }}>{step.description}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : <EmptyState title="No plan yet" description="Planning starts as soon as the execution is claimed by the orchestrator." />
              ) : null}

              {tab === "Tool calls" ? (
                toolCalls.length === 0 ? (
                  <EmptyState title="No tool calls recorded" description="Every invocation is persisted with arguments, risk, permission decision, latency and evidence reference." />
                ) : (
                  <div style={{ display: "grid", gap: 10 }}>
                    {toolCalls.map((call) => (
                      <div key={call.id} className="tl-card">
                        <div className="tl-title">
                          <span className="mono" style={{ fontSize: 12 }}>{call.tool}</span>
                          <span className="row" style={{ gap: 6 }}>
                            {call.integration ? <Badge tone={call.integration.mock ? "tone-amber" : "tone-green"}>{call.integration.mock ? "mock fixture" : "live"}</Badge> : null}
                            {call.injectionDetected ? <Badge tone="tone-red"><AlertTriangle size={10} /> injection neutralised</Badge> : null}
                            <RiskBadge risk={call.riskLevel} />
                            <Badge tone={call.status === "ok" ? "tone-green" : call.status === "denied" ? "tone-amber" : "tone-red"}>{call.status}</Badge>
                          </span>
                        </div>
                        <div className="row dim" style={{ fontSize: 10.5, marginTop: 6, gap: 12 }}>
                          <span>permission: {call.permission}</span>
                          {call.sandbox ? <span>sandbox: {call.sandbox}</span> : null}
                          <span>exit: {call.exitCode ?? "n/a"}</span>
                          <span>{formatDuration(call.latencyMs)}</span>
                          <span className="mono">{call.evidenceId}</span>
                        </div>
                        {call.rationale ? <div className="hint" style={{ marginTop: 6 }}>{call.rationale}</div> : null}
                        {call.errorClass ? <div className="amber" style={{ fontSize: 11.5, marginTop: 4 }}>[{call.errorClass}]</div> : null}
                        <details style={{ marginTop: 8 }}>
                          <summary className="hint" style={{ cursor: "pointer" }}>arguments &amp; output</summary>
                          <pre className="code" style={{ marginTop: 6 }}>{JSON.stringify(call.args, null, 2)}</pre>
                          {call.integration ? <div className="hint mono" style={{ marginTop: 6 }}>{call.integration.source}{call.integration.endpoint} · {call.integration.provenance || `${call.integration.attempts ?? 1} attempt(s)`}</div> : null}
                          {call.output ? <pre className="code" style={{ marginTop: 6, ...(call.status === "ok" ? {} : { borderColor: "rgba(255,96,112,0.3)" }) }}>{call.output}</pre> : null}
                        </details>
                      </div>
                    ))}
                  </div>
                )
              ) : null}

              {tab === "Verification" ? (
                verifications.length === 0 ? (
                  <EmptyState title="No verification runs yet" description="Verification is deterministic: exit codes from real validators, never model claims." />
                ) : (
                  <table className="table">
                    <thead><tr><th>Type</th><th>Command / validator</th><th>Result</th><th>Exit</th><th>Attempt</th><th>Evidence</th><th>Time</th></tr></thead>
                    <tbody>
                      {verifications.map((verification) => (
                        <tr key={verification.id}>
                          <td>{verification.kind.replaceAll("_", " ")}</td>
                          <td className="mono" style={{ fontSize: 11, maxWidth: 300 }}>
                            {verification.command || "—"}
                            {verification.output ? (
                              <details style={{ marginTop: 4 }}>
                                <summary className="hint" style={{ cursor: "pointer" }}>output</summary>
                                <pre className="code" style={{ marginTop: 4 }}>{verification.output}</pre>
                              </details>
                            ) : null}
                          </td>
                          <td><Badge tone={verification.passed ? "tone-green" : "tone-red"}>{verification.passed ? "PASS" : "FAIL"}</Badge></td>
                          <td className="mono">{verification.exitCode ?? "—"}</td>
                          <td className="mono dim">{verification.attempt}</td>
                          <td className="mono dim" style={{ fontSize: 10.5 }}>{verification.evidenceRef}</td>
                          <td className="dim" style={{ fontSize: 11 }}>{formatDateTime(verification.createdAt)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )
              ) : null}

              {tab === "Recovery" ? (
                failures.length === 0 ? (
                  <EmptyState title="No failures detected" description="When a step or verification fails, the harness classifies it, diagnoses the root cause, backs off and retries. Identical repeated failures halt the run; denials are never retried." />
                ) : (
                  <div className="timeline">
                    {failures.map((f) => (
                      <div key={f.seq} className="tl-item">
                        <div className="tl-rail">
                          <div className={`tl-node ${f.type === "failure.detected" ? "err" : f.type === "failure.diagnosed" ? "wait" : "run"}`}>
                            {f.type === "recovery.scheduled" ? <RefreshCcw size={11} /> : f.type === "failure.diagnosed" ? <Brain size={11} /> : <XCircle size={11} />}
                          </div>
                          <div className="tl-line" />
                        </div>
                        <div className="tl-card">
                          <div className="tl-title">
                            <span>{describeEvent(f)}</span>
                            <span className="dim mono" style={{ fontSize: 10 }}>#{f.seq}</span>
                          </div>
                          {f.payload?.repeated ? <div className="red" style={{ fontSize: 11.5, marginTop: 5 }}>Repeated identical failure — recovery halted to prevent a retry loop.</div> : null}
                        </div>
                      </div>
                    ))}
                  </div>
                )
              ) : null}

              {tab === "Approvals" ? (
                approvals.length === 0 ? (
                  <EmptyState title="No approvals requested" description="HIGH-risk and network operations pause here for explicit human approval." />
                ) : (
                  <div style={{ display: "grid", gap: 12 }}>
                    {approvals.map((approval) => (
                      <ApprovalCard key={approval.id} approval={approval} onDecided={load} />
                    ))}
                  </div>
                )
              ) : null}

              {tab === "Report" ? (
                execution.report ? (
                  <div style={{ display: "grid", gap: 12 }}>
                    {execution.finalSummary ? (
                      <div className="tl-card">
                        <div className="label">Executive summary</div>
                        <div className="hint" style={{ marginTop: 6, color: "var(--text)" }}>{execution.finalSummary}</div>
                      </div>
                    ) : null}
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
                      <div className="tl-card">
                        <div className="label">Changes applied</div>
                        <ul style={{ margin: "8px 0 0", paddingLeft: 17, display: "grid", gap: 7, fontSize: 12 }}>
                          {changes.length === 0 ? <li className="dim">No workspace mutations.</li> : changes.map((c) => <li key={c.id}><span className="mono">{c.tool} {c.args?.path ?? ""}</span>{c.decision === "approved" ? " — human-approved" : ""}</li>)}
                        </ul>
                      </div>
                      <div className="tl-card">
                        <div className="label">Blocked operations</div>
                        {blocked.length === 0 ? <div className="hint" style={{ marginTop: 6 }}>None.</div> : blocked.map((c) => (
                          <div key={c.id} className="hint" style={{ marginTop: 6 }}><span className="red">{c.tool}</span>: {String(c.output || "").slice(0, 160)}</div>
                        ))}
                      </div>
                    </div>
                    <div className="tl-card">
                      <div className="label">External evidence &amp; attribution</div>
                      {integrations.length === 0 ? <div className="hint" style={{ marginTop: 6 }}>No external integrations used.</div> : (
                        <table className="table" style={{ marginTop: 8 }}>
                          <thead><tr><th>Provider</th><th>Operation</th><th>Mode</th><th>Endpoint</th><th>Injection</th></tr></thead>
                          <tbody>
                            {integrations.map((c) => (
                              <tr key={c.id}>
                                <td>{c.integration.source}</td>
                                <td className="mono" style={{ fontSize: 11 }}>{c.tool}</td>
                                <td><Badge tone={c.integration.mock ? "tone-amber" : "tone-green"}>{c.integration.mock ? "mock fixture" : "live"}</Badge></td>
                                <td className="mono dim" style={{ fontSize: 10.5 }}>{c.integration.endpoint}</td>
                                <td>{c.injectionDetected ? <Badge tone="tone-red">{c.injectionMatches.join(", ") || "flagged"}</Badge> : <span className="dim">clean</span>}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      )}
                    </div>
                    <div className="tl-card">
                      <div className="label">Full evidence report</div>
                      <div style={{ marginTop: 8 }}><Markdown text={execution.report} /></div>
                    </div>
                  </div>
                ) : <EmptyState title="Report not generated yet" description="The report is produced from recorded evidence after the verification gate." />
              ) : null}

              {tab === "Changes" ? <DiffViewer executionId={id} verifications={verifications} /> : null}
              {tab === "Context" ? <ContextInspector executionId={id} live={!terminal} /> : null}

              {tab === "Audit" ? (
                <div style={{ display: "grid", gap: 12 }}>
                  <div className="row">
                    <Badge tone={audit.intact ? "tone-green" : "tone-red"}><ShieldCheck size={11} /> chain {audit.intact ? "intact" : "tampered"}</Badge>
                    <span className="mono dim" style={{ fontSize: 10.5 }}>{audit.events} events · head {String(audit.head ?? "").slice(0, 24)}…</span>
                  </div>
                  {audit.issues?.length ? <ErrorNote>{audit.issues.join(" · ")}</ErrorNote> : null}
                  <table className="table">
                    <thead><tr><th>#</th><th>Event</th><th>Message</th><th>Hash</th><th>Time</th></tr></thead>
                    <tbody>
                      {events.slice(-80).reverse().map((event) => (
                        <tr key={event.id}>
                          <td className="mono">{event.seq}</td>
                          <td><Badge tone={eventTone(event.type)}>{event.type}</Badge></td>
                          <td className="hint" style={{ maxWidth: 380 }}>{event.message}</td>
                          <td className="mono dim" style={{ fontSize: 10 }}>{String(event.hash).slice(0, 16)}…</td>
                          <td className="dim" style={{ fontSize: 10.5 }}>{formatDateTime(event.createdAt)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : null}
            </div>
          </Panel>

          {pendingApprovals.length > 0 ? (
            <Panel title="Awaiting human approval" icon={<ShieldCheck size={14} />}>
              <div style={{ display: "grid", gap: 12 }}>
                {pendingApprovals.map((approval) => (
                  <ApprovalCard key={approval.id} approval={approval} onDecided={load} compact />
                ))}
              </div>
            </Panel>
          ) : null}
        </div>

        <div style={{ display: "grid", gap: 16, alignContent: "start" }}>
          <Panel title="Live activity" icon={<Radio size={14} />} actions={<span className="dim" style={{ fontSize: 11 }}>{eventsToShow.length} events</span>} bodyClass="">
            <div style={{ maxHeight: 430, overflow: "auto", padding: "12px 14px", display: "grid", gap: 8 }}>
              {eventsToShow.length === 0 ? (
                <div className="dim" style={{ fontSize: 12 }}>Waiting for the first trace event…</div>
              ) : (
                eventsToShow.slice(-70).map((event) => (
                  <div key={event.id} style={{ display: "grid", gap: 3, paddingBottom: 7, borderBottom: "1px solid var(--line-soft)" }}>
                    <div className="between" style={{ gap: 8 }}>
                      <Badge tone={eventTone(event.type)}>{event.type}</Badge>
                      <span className="dim mono" style={{ fontSize: 10 }}>{event.seq}</span>
                    </div>
                    <div style={{ fontSize: 11.5, lineHeight: 1.5 }}>{event.message}</div>
                    <div className="dim" style={{ fontSize: 10 }}>{formatDateTime(event.createdAt)}</div>
                  </div>
                ))
              )}
            </div>
          </Panel>

          <Panel title="Context &amp; memory" icon={<Brain size={14} />}>
            <div style={{ display: "grid", gap: 12 }}>
              <ProgressBar value={contextUtil} label="Context window utilisation" tone={contextUtil > 0.85 ? "warn" : "ok"} />
              <div className="between" style={{ fontSize: 11.5 }}>
                <span className="dim">compactions</span>
                <span className="mono">{execution.compactions ?? 0}</span>
              </div>
              <div className="between" style={{ fontSize: 11.5 }}>
                <span className="dim">checkpoints</span>
                <span className="mono">{checkpoints.length}</span>
              </div>
              <div className="between" style={{ fontSize: 11.5 }}>
                <span className="dim">workspace memory</span>
                <span className="mono">{execution.workspace}</span>
              </div>
              {context ? (
                <>
                  <div className="between" style={{ fontSize: 11.5 }}>
                    <span className="dim">memories retrieved</span>
                    <span className="mono">{context.retrieved?.length ?? 0}</span>
                  </div>
                  <div className="between" style={{ fontSize: 11.5 }}>
                    <span className="dim">outputs in ledger</span>
                    <span className="mono">{context.ledgerSize}</span>
                  </div>
                </>
              ) : null}
              <Link href="/memory" className="btn btn-sm"><Brain size={12} /> Inspect memory</Link>
            </div>
          </Panel>

          <Panel title="Verification gate" icon={<ShieldCheck size={14} />}>
            {verifications.length === 0 ? (
              <div className="hint">No verification recorded yet. A run can only complete after the acceptance gate exits 0.</div>
            ) : (
              <div style={{ display: "grid", gap: 9 }}>
                {verifications.slice(-5).reverse().map((verification) => (
                  <div key={verification.id} className="between" style={{ gap: 8 }}>
                    <div>
                      <div style={{ fontSize: 12 }}>{verification.kind.replaceAll("_", " ")}</div>
                      <div className="dim mono" style={{ fontSize: 10 }}>{verification.command}</div>
                    </div>
                    <Badge tone={verification.passed ? "tone-green" : "tone-red"}>{verification.passed ? "PASS" : "FAIL"}</Badge>
                  </div>
                ))}
              </div>
            )}
          </Panel>

          <Panel title="Evidence &amp; integrity" icon={<FileCode2 size={14} />}>
            <div style={{ display: "grid", gap: 9, fontSize: 11.5 }}>
              <div className="between"><span className="dim">report generated</span><span>{execution.report ? (reportEvent ? timeAgo(reportEvent.createdAt) : "yes") : "pending"}</span></div>
              <div className="between"><span className="dim">status</span><Badge tone={statusTone(effectiveStatus)}>{effectiveStatus}</Badge></div>
              <div className="between"><span className="dim">risk class</span><Badge tone={riskTone(execution.riskLevel)}>{execution.riskLevel}</Badge></div>
              <div className="between"><span className="dim">retries / limit</span><span className="mono">{execution.retries} / {execution.retryLimit ?? 4}</span></div>
              <div className="between"><span className="dim">started</span><span>{formatDateTime(execution.startedAt)}</span></div>
              <Link href={`/api/executions/${id}/audit`} className="btn btn-sm" prefetch={false}><Download size={12} /> Download audit JSON</Link>
            </div>
          </Panel>
        </div>
      </div>
    </>
  );
}
