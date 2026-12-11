"use client";

import { AlertOctagon, Ban, FileLock2, KeyRound, Link2, ShieldAlert, ShieldCheck, Siren } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { Badge, ErrorNote, Panel, RiskBadge, Spinner } from "@/components/ui";
import { timeAgo } from "@/lib/format";
import { getJson } from "@/lib/client";

const SEV_TONE = { critical: "tone-red", high: "tone-red", medium: "tone-amber", low: "" };
const KIND_LABEL = {
  "security.bypass_blocked": "Denial bypass blocked",
  "security.injection_detected": "Prompt injection neutralised",
  "sandbox.unavailable": "Sandbox unavailable",
  "tool.reconciliation_required": "External action needs reconciliation",
  "budget.exceeded": "Budget exceeded",
  "tool.blocked": "Action blocked",
  "integrity.failed": "Protected file tampered",
};

export default function SecurityCenter() {
  const [days, setDays] = useState(30);
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState("all");

  useEffect(() => {
    let alive = true;
    setData(null);
    getJson(`/api/security?days=${days}`)
      .then((d) => alive && (setData(d), setError("")))
      .catch((e) => alive && setError(e.message));
    return () => {
      alive = false;
    };
  }, [days]);

  const header = (
    <div className="between">
      <div>
        <h1 className="page-title">Security center</h1>
        <p className="page-sub">
          Posture and every security-relevant record across executions: blocked actions, neutralised injections, tampering, approvals and a fresh
          re-verification of the audit chains. Computed from stored records; nothing is sampled.
        </p>
      </div>
      <select className="select" style={{ width: 150 }} value={days} onChange={(e) => setDays(Number(e.target.value))} aria-label="Time window">
        <option value={1}>Last 24 hours</option>
        <option value={7}>Last 7 days</option>
        <option value={30}>Last 30 days</option>
        <option value={90}>Last 90 days</option>
      </select>
    </div>
  );

  if (!data) return <>{header}<div className="panel"><div className="panel-body">{error ? <ErrorNote>{error}</ErrorNote> : <Spinner label="Loading security records" />}</div></div></>;

  const t = data.totals;
  const p = data.posture;
  const kinds = [...new Set(data.incidents.map((i) => i.kind))];
  const incidents = filter === "all" ? data.incidents : data.incidents.filter((i) => i.kind === filter);

  return (
    <>
      {header}

      <div className="grid-kpi">
        <div className="kpi"><div className="kpi-label"><Ban size={12} /> actions blocked</div><div className="kpi-value">{t.blocked}</div><div className="kpi-hint">across {t.executions} executions</div></div>
        <div className="kpi"><div className="kpi-label"><ShieldAlert size={12} /> bypasses blocked</div><div className="kpi-value" style={t.bypassBlocked ? { color: "var(--red)" } : undefined}>{t.bypassBlocked}</div><div className="kpi-hint">denied effect tried another way</div></div>
        <div className="kpi"><div className="kpi-label"><Siren size={12} /> injections neutralised</div><div className="kpi-value" style={t.injections ? { color: "var(--amber)" } : undefined}>{t.injections}</div><div className="kpi-hint">in web pages and MCP results</div></div>
        <div className="kpi"><div className="kpi-label"><FileLock2 size={12} /> tamper detections</div><div className="kpi-value" style={t.integrityFailures ? { color: "var(--red)" } : undefined}>{t.integrityFailures}</div><div className="kpi-hint">protected files changed</div></div>
        <div className="kpi"><div className="kpi-label"><Link2 size={12} /> audit chains</div><div className="kpi-value" style={{ color: t.auditBroken ? "var(--red)" : "var(--green)" }}>{t.auditBroken ? `${t.auditBroken} broken` : "intact"}</div><div className="kpi-hint">{t.auditChecked} most recent re-verified now</div></div>
      </div>

      <div className="split">
        <Panel title="Posture" icon={<ShieldCheck size={14} />}>
          <dl className="kv">
            <dt>Sandbox</dt>
            <dd>
              <Badge tone={p.sandbox.isolated ? "tone-green" : "tone-red"} dot>{p.sandbox.ready ? (p.sandbox.isolated ? `${p.sandbox.backend}${p.sandbox.runtime ? ` · ${p.sandbox.runtime}` : ""}` : "unsafe host processes") : "unavailable"}</Badge>
              <div className="dim" style={{ fontSize: 11.5, marginTop: 4 }}>{p.sandbox.note}</div>
            </dd>
            <dt>Authentication</dt>
            <dd><Badge tone={p.auth.mode === "required" ? "tone-green" : "tone-red"} dot>{p.auth.mode}</Badge>{p.auth.separationOfDuties ? <Badge tone="tone-blue">separation of duties</Badge> : null}{p.auth.warning ? <div className="dim" style={{ fontSize: 11.5, marginTop: 4 }}>{p.auth.warning}</div> : null}</dd>
            <dt>Tools</dt>
            <dd>{p.tools.total} registered · {p.tools.highRisk} high-risk · {p.tools.external} with external side effects <span className="dim">({Object.entries(p.tools.bySource).map(([k, v]) => `${v} ${k}`).join(", ")})</span></dd>
            {data.tokens ? (
              <>
                <dt>API tokens</dt>
                <dd>{data.tokens.active} active ({Object.entries(data.tokens.activeByRole).map(([r, n]) => `${n} ${r}`).join(", ")}) · {data.tokens.revoked} revoked · {data.tokens.expired} expired</dd>
              </>
            ) : null}
          </dl>
        </Panel>

        <Panel title="Findings" icon={<AlertOctagon size={14} />} bodyClass="">
          {p.findings.length ? (
            <ul className="attention-list">
              {p.findings.map((f) => (
                <li key={f.title}>
                  <Badge tone={SEV_TONE[f.severity]}>{f.severity}</Badge>
                  <span><strong>{f.title}.</strong> <span className="dim">{f.detail}</span></span>
                </li>
              ))}
            </ul>
          ) : <div className="panel-body dim">No configuration weaknesses found.</div>}
          {!data.tokens ? <div className="panel-body hint" style={{ borderTop: "1px solid var(--line-soft)" }}><KeyRound size={11} /> Token hygiene is shown to admins only.</div> : null}
        </Panel>
      </div>

      <Panel
        title={`Incidents (${incidents.length})`}
        icon={<Siren size={14} />}
        actions={
          kinds.length > 1 ? (
            <select className="select" style={{ width: 230 }} value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter incidents">
              <option value="all">All kinds</option>
              {kinds.map((k) => <option key={k} value={k}>{KIND_LABEL[k] || k}</option>)}
            </select>
          ) : null
        }
        bodyClass=""
      >
        {incidents.length ? (
          <div style={{ overflowX: "auto", maxHeight: 460 }}>
            <table className="table">
              <thead><tr><th>Severity</th><th>What</th><th>Execution</th><th>Evidence</th><th>When</th></tr></thead>
              <tbody>
                {incidents.map((i, n) => (
                  <tr key={`${i.evidence}-${n}`}>
                    <td><Badge tone={SEV_TONE[i.severity]}>{i.severity}</Badge></td>
                    <td style={{ maxWidth: 480 }}><div style={{ fontWeight: 600, fontSize: 12.5 }}>{KIND_LABEL[i.kind] || i.kind}</div><div className="dim" style={{ fontSize: 11.5 }}>{i.summary}</div></td>
                    <td><Link className="link mono" style={{ fontSize: 10.5 }} href={`/executions/${i.executionId}`}>{i.executionId}</Link></td>
                    <td className="mono dim" style={{ fontSize: 10.5 }}>{i.evidence}</td>
                    <td className="dim" style={{ fontSize: 11 }}>{timeAgo(i.ts)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <div className="panel-body dim">No security incidents in this window.</div>}
      </Panel>

      <div className="split">
        <Panel title="Why actions were blocked" icon={<Ban size={14} />} bodyClass="">
          {data.blockedByReason.length ? (
            <table className="table">
              <thead><tr><th>Decision</th><th>Reason</th><th>Risk</th><th>Count</th></tr></thead>
              <tbody>
                {data.blockedByReason.map((b) => (
                  <tr key={`${b.decision}-${b.error_class}-${b.risk}`}>
                    <td>{b.decision === "invalid" ? "rejected (invalid arguments)" : b.decision}</td>
                    <td className="mono" style={{ fontSize: 11 }}>{b.error_class || "—"}</td>
                    <td><RiskBadge risk={b.risk} /></td>
                    <td className="mono">{b.n}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : <div className="panel-body dim">Nothing was blocked in this window.</div>}
        </Panel>

        <Panel title="Recent approval decisions" icon={<ShieldCheck size={14} />} bodyClass="">
          {data.approvals.length ? (
            <div style={{ overflowX: "auto", maxHeight: 380 }}>
              <table className="table">
                <thead><tr><th>Action</th><th>Decision</th><th>By</th><th>When</th></tr></thead>
                <tbody>
                  {data.approvals.map((a) => (
                    <tr key={a.id}>
                      <td style={{ maxWidth: 260 }}><div className="mono" style={{ fontSize: 11, wordBreak: "break-all" }}>{(a.command || a.tool).slice(0, 90)}</div><RiskBadge risk={a.risk} /></td>
                      <td><Badge tone={a.status === "approved" ? "tone-green" : a.status === "rejected" ? "tone-red" : "tone-amber"}>{a.status}</Badge>{a.decision_note ? <div className="dim" style={{ fontSize: 10.5, maxWidth: 220 }}>{a.decision_note.slice(0, 120)}</div> : null}</td>
                      <td style={{ fontSize: 11.5 }}>{a.decided_by || <span className="dim">—</span>}</td>
                      <td className="dim" style={{ fontSize: 11 }}>{timeAgo(a.decided_at || a.created_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <div className="panel-body dim">No approval decisions in this window.</div>}
        </Panel>
      </div>

      {data.audit.broken.length ? (
        <Panel title="Broken audit chains" icon={<Link2 size={14} />} bodyClass="">
          <table className="table">
            <tbody>
              {data.audit.broken.map((b) => (
                <tr key={b.id}><td><Link className="link mono" href={`/executions/${b.id}`}>{b.id}</Link></td><td>breaks at event #{b.brokenAt}</td><td className="dim">{b.reason}</td></tr>
              ))}
            </tbody>
          </table>
        </Panel>
      ) : null}
    </>
  );
}
