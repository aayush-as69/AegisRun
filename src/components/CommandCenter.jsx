"use client";

import { Activity, AlertTriangle, CheckCircle2, Cpu, PlusCircle, ShieldAlert, XCircle } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { Badge, EmptyState, ErrorNote, Panel, ProgressBar, RiskBadge, Spinner, StateBadge } from "@/components/ui";
import { formatDuration, formatNumber, timeAgo } from "@/lib/format";
import { getJson } from "@/lib/client";

const LEVEL_TONE = { high: "tone-red", medium: "tone-amber", low: "" };

function ago(ms) {
  if (ms == null) return "never";
  return ms < 60_000 ? `${Math.round(ms / 1000)}s ago` : `${Math.round(ms / 60_000)} min ago`;
}

export default function CommandCenter() {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    const load = () =>
      getJson("/api/command")
        .then((d) => alive && (setData(d), setError("")))
        .catch((e) => alive && setError(e.message));
    load();
    const t = setInterval(load, 3000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);

  if (!data) return <div className="panel"><div className="panel-body">{error ? <ErrorNote>{error}</ErrorNote> : <Spinner label="Loading command center" />}</div></div>;

  const aliveWorkers = data.workers.filter((w) => w.alive).length;
  const done24 = data.last24h.COMPLETED || 0;
  const failed24 = (data.last24h.FAILED || 0) + (data.last24h.BUDGET_EXCEEDED || 0);

  return (
    <>
      <div className="between">
        <div>
          <h1 className="page-title">Command center</h1>
          <p className="page-sub">What is running now, what is waiting on a person, and whether the workers are keeping up. Refreshes every 3 seconds.</p>
        </div>
        <Link href="/new" className="btn btn-primary"><PlusCircle size={13} /> New execution</Link>
      </div>
      {error ? <ErrorNote>{error}</ErrorNote> : null}

      <div className="grid-kpi">
        <div className="kpi"><div className="kpi-label"><Activity size={12} /> running</div><div className="kpi-value">{data.active.length}</div><div className="kpi-hint">{data.queue.queued} queued · {data.queue.leased} leased</div></div>
        <div className="kpi"><div className="kpi-label"><ShieldAlert size={12} /> awaiting approval</div><div className="kpi-value" style={data.approvals.length ? { color: "var(--amber)" } : undefined}>{data.approvals.length}</div><div className="kpi-hint">oldest {data.approvals[0] ? formatDuration(data.approvals[0].waitingMs) : "—"}</div></div>
        <div className="kpi"><div className="kpi-label"><Cpu size={12} /> workers alive</div><div className="kpi-value" style={!aliveWorkers && data.queue.queued ? { color: "var(--red)" } : undefined}>{aliveWorkers}</div><div className="kpi-hint">{data.queue.staleLeases} stale lease{data.queue.staleLeases === 1 ? "" : "s"}</div></div>
        <div className="kpi"><div className="kpi-label"><CheckCircle2 size={12} /> last 24 h</div><div className="kpi-value" style={{ fontSize: 20 }}><span style={{ color: "var(--green)" }}>{done24}</span> <span className="dim" style={{ fontSize: 12 }}>completed</span></div><div className="kpi-hint">{failed24} failed · {data.queue.dead} dead-lettered job{data.queue.dead === 1 ? "" : "s"} total</div></div>
      </div>

      {data.attention.length ? (
        <Panel title="Needs attention" icon={<AlertTriangle size={14} />} bodyClass="">
          <ul className="attention-list">
            {data.attention.map((a, i) => (
              <li key={`${a.kind}-${a.executionId || ""}-${i}`}>
                <Badge tone={LEVEL_TONE[a.level]}>{a.level}</Badge>
                <span>{a.text}</span>
                {a.approvalId ? <Link className="link" href="/approvals">Review</Link> : a.executionId ? <Link className="link mono" href={`/executions/${a.executionId}`}>{a.executionId}</Link> : null}
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}

      <Panel title="Live executions" icon={<Activity size={14} />} bodyClass="">
        {data.active.length ? (
          <div style={{ overflowX: "auto" }}>
            <table className="table">
              <thead><tr><th>Execution</th><th>State</th><th>Progress</th><th>Worker</th><th>Retries</th><th>Tokens</th><th>Running for</th></tr></thead>
              <tbody>
                {data.active.map((e) => (
                  <tr key={e.id}>
                    <td style={{ maxWidth: 340 }}>
                      <Link href={`/executions/${e.id}`} className="link" style={{ fontWeight: 600 }}>{e.task.length > 90 ? `${e.task.slice(0, 90)}…` : e.task}</Link>
                      <div className="dim mono" style={{ fontSize: 10.5 }}>{e.id} · {e.workspace} · {e.provider}</div>
                    </td>
                    <td>
                      <StateBadge status={e.status} />
                      {e.pendingApprovals ? <div style={{ marginTop: 4 }}><Badge tone="tone-amber">{e.pendingApprovals} approval{e.pendingApprovals > 1 ? "s" : ""}</Badge></div> : null}
                    </td>
                    <td style={{ minWidth: 150 }}>
                      {e.step.total ? <ProgressBar value={Math.min(e.step.current, e.step.total) / e.step.total} label={`step ${Math.min(e.step.current + 1, e.step.total)}/${e.step.total}${e.step.title ? ` · ${e.step.title}` : ""}`} /> : <span className="dim">planning</span>}
                    </td>
                    <td style={{ fontSize: 11.5 }}>
                      {e.worker ? (
                        <>
                          <span className="mono">{e.worker.id}</span>
                          <div className={e.worker.leaseExpired ? "" : "dim"} style={e.worker.leaseExpired ? { color: "var(--red)" } : undefined}>heartbeat {ago(e.worker.heartbeatAgoMs)}{e.worker.leaseExpired ? " · lease expired" : ""}</div>
                        </>
                      ) : e.orphaned ? <Badge tone="tone-red">no job</Badge> : <span className="dim">{e.job?.status || "—"}</span>}
                    </td>
                    <td className="mono">{e.retries}</td>
                    <td className="mono">{formatNumber(e.tokens)}</td>
                    <td className="mono" style={{ fontSize: 11 }}>{formatDuration(e.elapsedMs)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <EmptyState title="Nothing is running" description="Executions appear here from the moment they are queued until they reach a final state." action={<Link href="/new" className="btn btn-primary btn-sm"><PlusCircle size={12} /> Start one</Link>} />
        )}
      </Panel>

      <div className="split">
        <Panel title="Approval queue" icon={<ShieldAlert size={14} />} actions={<Link href="/approvals" className="btn btn-sm">Open approvals</Link>} bodyClass="">
          {data.approvals.length ? (
            <table className="table">
              <thead><tr><th>Action</th><th>Risk</th><th>Waiting</th></tr></thead>
              <tbody>
                {data.approvals.map((a) => (
                  <tr key={a.id}>
                    <td>
                      <div className="mono" style={{ fontSize: 11.5 }}>{a.command || a.tool}</div>
                      <Link href={`/executions/${a.executionId}`} className="dim link" style={{ fontSize: 11 }}>{a.task.slice(0, 70)}</Link>
                    </td>
                    <td><RiskBadge risk={a.risk} /></td>
                    <td className="mono" style={{ fontSize: 11 }}>{formatDuration(a.waitingMs)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : <div className="panel-body dim">No action is waiting for a person.</div>}
        </Panel>

        <Panel title="Workers" icon={<Cpu size={14} />} bodyClass="">
          {data.workers.length ? (
            <table className="table">
              <thead><tr><th>Worker</th><th>State</th><th>Jobs held</th><th>Done (1 h)</th></tr></thead>
              <tbody>
                {data.workers.map((w) => (
                  <tr key={w.id}>
                    <td className="mono" style={{ fontSize: 11 }}>{w.id}</td>
                    <td><Badge tone={w.alive ? "tone-green" : ""} dot>{w.alive ? "alive" : `last seen ${ago(w.lastHeartbeatAgoMs)}`}</Badge></td>
                    <td className="mono">{w.leased}</td>
                    <td className="mono">{w.doneLastHour}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : <div className="panel-body dim">No worker has held a job in the last hour. Executions are run by <span className="mono">aegisrun worker</span> processes (or by the web server itself when <span className="mono">AEGIS_INLINE_WORKER=1</span>, for local development).</div>}
        </Panel>
      </div>

      {data.recentFailures.length ? (
        <Panel title="Failed in the last 24 hours" icon={<XCircle size={14} />} bodyClass="">
          <table className="table">
            <tbody>
              {data.recentFailures.map((f) => (
                <tr key={f.id}>
                  <td style={{ maxWidth: 420 }}>
                    <Link href={`/executions/${f.id}`} className="link">{f.task.slice(0, 90)}</Link>
                    <div className="dim" style={{ fontSize: 11 }}>{String(f.error || "").slice(0, 200)}</div>
                  </td>
                  <td><StateBadge status={f.status} /></td>
                  <td className="dim" style={{ fontSize: 11 }}>{timeAgo(f.finishedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>
      ) : null}
    </>
  );
}
