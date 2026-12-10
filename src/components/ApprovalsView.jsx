"use client";

import { History, ShieldCheck } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import ApprovalCard from "@/components/ApprovalCard";
import { Badge, EmptyState, ErrorNote, Panel, Spinner } from "@/components/ui";
import { formatDateTime } from "@/lib/format";
import { getJson } from "@/lib/client";

export default function ApprovalsView() {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");

  async function load() {
    try {
      const payload = await getJson("/api/approvals");
      setData(payload);
      setError("");
    } catch (err) {
      setError(err.message);
    }
  }

  useEffect(() => {
    load();
    const timer = setInterval(load, 3000);
    return () => clearInterval(timer);
  }, []);

  if (!data) {
    return <div className="panel"><div className="panel-body">{error ? <ErrorNote>{error}</ErrorNote> : <Spinner label="Loading approval queue" />}</div></div>;
  }

  const pending = data.approvals.filter((approval) => approval.status === "pending");
  const history = data.approvals.filter((approval) => approval.status !== "pending");

  return (
    <>
      <div>
        <h1 className="page-title">Approval center</h1>
        <p className="page-sub">
          Execution pauses whenever an action exceeds its permission grant. Approvals are bound to the exact tool arguments and
          recorded immutably. A model can never approve its own operation, pending requests auto-reject when they time out, and edited arguments require a fresh approval.
        </p>
      </div>

      {error ? <ErrorNote>{error}</ErrorNote> : null}

      <div className="grid-kpi">
        <div className="kpi">
          <div className="kpi-label"><ShieldCheck size={12} /> pending</div>
          <div className="kpi-value" style={{ color: pending.length ? "var(--amber)" : undefined }}>{pending.length}</div>
          <div className="kpi-hint">blocking execution</div>
        </div>
        <div className="kpi">
          <div className="kpi-label"><History size={12} /> decided</div>
          <div className="kpi-value">{history.length}</div>
          <div className="kpi-hint">immutable decision record</div>
        </div>
        <div className="kpi">
          <div className="kpi-label">Approved</div>
          <div className="kpi-value" style={{ color: "var(--green)" }}>{data.approvals.filter((a) => a.status === "approved").length}</div>
          <div className="kpi-hint">human-granted operations</div>
        </div>
        <div className="kpi">
          <div className="kpi-label">Rejected / timed out</div>
          <div className="kpi-value" style={{ color: "var(--red)" }}>{data.approvals.filter((a) => ["rejected", "cancelled"].includes(a.status)).length}</div>
          <div className="kpi-hint">blocked by policy</div>
        </div>
      </div>

      <Panel title="Pending approvals" icon={<ShieldCheck size={14} />} actions={<Badge tone={pending.length ? "tone-amber" : "tone-green"}>{pending.length ? `${pending.length} waiting` : "queue clear"}</Badge>}>
        {pending.length === 0 ? (
          <EmptyState
            title="No operations waiting"
            description="Run the approval-gated demo: in assisted mode every file modification pauses here for an explicit, hash-bound decision."
            action={<Link href="/executions" className="btn btn-sm">Open executions</Link>}
          />
        ) : (
          <div style={{ display: "grid", gap: 14 }}>
            {pending.map((approval) => (
              <div key={approval.id} style={{ display: "grid", gap: 8 }}>
                <div className="row" style={{ gap: 8 }}>
                  <Badge tone="tone-blue">execution</Badge>
                  <Link href={`/executions/${approval.executionId}`} className="link mono" style={{ fontSize: 11.5 }}>
                    {approval.executionId}
                  </Link>
                  <span className="dim" style={{ fontSize: 11.5, maxWidth: 520, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {approval.execution?.task}
                  </span>
                </div>
                <ApprovalCard approval={approval} onDecided={load} />
              </div>
            ))}
          </div>
        )}
      </Panel>

      <Panel title="Decision history" icon={<History size={14} />} bodyClass="">
        {history.length === 0 ? (
          <div className="panel-body"><div className="dim" style={{ fontSize: 12 }}>No decisions recorded yet.</div></div>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table className="table">
              <thead>
                <tr><th>Tool</th><th>Risk</th><th>Status</th><th>Decided by</th><th>Note</th><th>Execution</th><th>When</th></tr>
              </thead>
              <tbody>
                {history.map((approval) => (
                  <tr key={approval.id}>
                    <td className="mono" style={{ fontSize: 11.5 }}>{approval.tool}</td>
                    <td><Badge tone={approval.riskLevel === "CRITICAL" ? "tone-red" : "tone-amber"}>{approval.riskLevel}</Badge></td>
                    <td><Badge tone={approval.status === "approved" ? "tone-green" : approval.status === "modification_requested" ? "tone-violet" : "tone-red"}>{approval.status.replaceAll("_", " ")}</Badge></td>
                    <td className="dim">{approval.decidedBy ?? "—"}</td>
                    <td className="dim" style={{ maxWidth: 260 }}>{approval.decisionNote ?? "—"}</td>
                    <td><Link href={`/executions/${approval.executionId}`} className="link mono" style={{ fontSize: 10.5 }}>{approval.executionId}</Link></td>
                    <td className="dim" style={{ fontSize: 11 }}>{formatDateTime(approval.decidedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </>
  );
}
