"use client";

import { Clock, Pencil, ShieldAlert, ThumbsDown, ThumbsUp, X } from "lucide-react";
import { useEffect, useState } from "react";
import { Badge, ErrorNote, RiskBadge } from "@/components/ui";
import { formatDateTime } from "@/lib/format";
import { postJson } from "@/lib/client";

function useCountdown(expiresAt, active) {
  const [left, setLeft] = useState(null);
  useEffect(() => {
    if (!expiresAt || !active) return undefined;
    const tick = () => setLeft(Math.max(0, new Date(expiresAt).getTime() - Date.now()));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [expiresAt, active]);
  return left;
}

function fmtLeft(ms) {
  if (ms == null) return "";
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  return h > 0 ? `${h}h ${String(m).padStart(2, "0")}m` : `${m}:${String(sec).padStart(2, "0")}`;
}

export default function ApprovalCard({ approval, onDecided, compact = false }) {
  const [note, setNote] = useState("");
  const [modifyOpen, setModifyOpen] = useState(false);
  const [modified, setModified] = useState(JSON.stringify(approval.args ?? {}, null, 2));
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");

  async function decide(decision, extra = {}) {
    setBusy(decision);
    setError("");
    try {
      await postJson(`/api/approvals/${approval.id}`, { decision, note, decidedBy: "operator", ...extra });
      if (onDecided) onDecided(approval.id, decision);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  }

  async function submitModification() {
    let parsed;
    try {
      parsed = JSON.parse(modified);
    } catch {
      setError("Modified arguments must be valid JSON.");
      return;
    }
    setModifyOpen(false);
    await decide("modify", { modifiedArgs: parsed });
  }

  const pending = approval.status === "pending";
  const left = useCountdown(approval.expiresAt, pending);

  return (
    <div className="panel" style={{ borderColor: pending ? "rgba(255,182,72,0.35)" : undefined }}>
      <div className="panel-head">
        <div className="panel-title">
          <ShieldAlert size={14} style={{ color: pending ? "var(--amber)" : "var(--muted)" }} />
          {approval.action || approval.tool}
        </div>
        <div className="row" style={{ gap: 6 }}>
          <RiskBadge risk={approval.riskLevel} />
          <Badge tone={approval.status === "approved" ? "tone-green" : approval.status === "pending" ? "tone-amber" : approval.status === "modification_requested" ? "tone-violet" : "tone-red"}>
            {approval.status.replaceAll("_", " ")}
          </Badge>
        </div>
      </div>
      <div className="panel-body" style={{ display: "grid", gap: 11 }}>
        <div style={{ display: "grid", gridTemplateColumns: compact ? "1fr" : "1fr 1fr", gap: 10 }}>
          <div>
            <div className="label">Tool</div>
            <div className="mono" style={{ fontSize: 12 }}>{approval.tool}</div>
          </div>
          <div>
            <div className="label">Requested</div>
            <div style={{ fontSize: 12 }}>{formatDateTime(approval.requestedAt)}</div>
            {pending && left != null ? (
              <div className={`mono ${left < 120000 ? "red" : "amber"}`} style={{ fontSize: 11, marginTop: 3 }}>
                <Clock size={10} style={{ display: "inline", marginRight: 4 }} />
                auto-rejects in {fmtLeft(left)}
              </div>
            ) : null}
          </div>
        </div>

        <div>
          <div className="label">Reason</div>
          <div className="hint" style={{ marginTop: 4 }}>{approval.reason}</div>
        </div>
        <div>
          <div className="label">Potential consequences</div>
          <div className="hint" style={{ marginTop: 4 }}>{approval.consequences}</div>
        </div>
        {approval.command ? (
          <div>
            <div className="label">Command</div>
            <div className="code" style={{ marginTop: 4, maxHeight: 90 }}>{approval.command}</div>
          </div>
        ) : null}
        {approval.affectedFiles?.length ? (
          <div>
            <div className="label">Files affected</div>
            <div className="tag-list" style={{ marginTop: 5 }}>
              {approval.affectedFiles.map((file) => (
                <span key={file} className="badge mono">{file}</span>
              ))}
            </div>
          </div>
        ) : null}

        <div>
          <div className="label">Exact action arguments · hash {String(approval.argsHash).slice(0, 16)}…</div>
          <pre className="code" style={{ marginTop: 5 }}>{JSON.stringify(approval.args, null, 2)}</pre>
        </div>

        {approval.modifiedArgs ? (
          <div>
            <div className="label">Reviewer-modified arguments (not covered by this approval)</div>
            <pre className="code" style={{ marginTop: 5, borderColor: "rgba(160,113,255,0.35)" }}>{JSON.stringify(approval.modifiedArgs, null, 2)}</pre>
            <div className="hint" style={{ marginTop: 4 }}>The harness re-validated these arguments, re-applied policy and requested a fresh approval bound to their hash.</div>
          </div>
        ) : null}

        {error ? <ErrorNote>{error}</ErrorNote> : null}

        {pending ? (
          <div style={{ display: "grid", gap: 9 }}>
            <input className="input" placeholder="Decision note (recorded in the immutable audit trail)" value={note} onChange={(event) => setNote(event.target.value)} />
            <div className="row">
              <button className="btn btn-primary btn-sm" disabled={Boolean(busy)} onClick={() => decide("approve")}>
                <ThumbsUp size={12} /> {busy === "approve" ? "Approving…" : "Approve once"}
              </button>
              <button className="btn btn-danger btn-sm" disabled={Boolean(busy)} onClick={() => decide("reject")}>
                <ThumbsDown size={12} /> {busy === "reject" ? "Rejecting…" : "Reject"}
              </button>
              <button className="btn btn-sm" disabled={Boolean(busy)} onClick={() => setModifyOpen(true)}>
                <Pencil size={12} /> Edit arguments
              </button>
              <span className="hint" style={{ marginLeft: "auto" }}>Approval is bound to the exact argument hash above.</span>
            </div>
          </div>
        ) : (
          <div className="hint">
            Decided by {approval.decidedBy ?? "—"} at {formatDateTime(approval.decidedAt)}
            {approval.decisionNote ? ` · “${approval.decisionNote}”` : ""}
          </div>
        )}
      </div>

      {modifyOpen ? (
        <div className="modal-backdrop" onClick={() => setModifyOpen(false)}>
          <div className="modal" onClick={(event) => event.stopPropagation()}>
            <div className="between" style={{ marginBottom: 12 }}>
              <div className="panel-title">Propose modified arguments</div>
              <button className="btn btn-sm" onClick={() => setModifyOpen(false)}><X size={13} /></button>
            </div>
            <p className="hint" style={{ marginBottom: 10 }}>
              Edited arguments are a new proposed action. The harness validates them against the tool schema, re-applies policy
              (risk can escalate) and, if approval is still required, pauses again with a fresh approval bound to the new hash. The
              original approval record is never rewritten.
            </p>
            <textarea className="textarea mono" style={{ minHeight: 160 }} value={modified} onChange={(event) => setModified(event.target.value)} />
            <div className="row" style={{ marginTop: 12, justifyContent: "flex-end" }}>
              <button className="btn btn-sm" onClick={() => setModifyOpen(false)}>Cancel</button>
              <button className="btn btn-primary btn-sm" onClick={submitModification}>Submit modification</button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
