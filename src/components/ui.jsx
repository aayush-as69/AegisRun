"use client";

import { AlertTriangle, ArrowUpRight, CheckCircle2, Clock, Loader2, ShieldAlert, XCircle } from "lucide-react";
import Link from "next/link";
import { formatDateTime, riskTone, statusTone, timeAgo } from "@/lib/format";

export function Badge({ children, tone = "", dot = false, title }) {
  return (
    <span className={`badge ${tone}`} title={title}>
      {dot ? <span className="badge-dot" /> : null}
      {children}
    </span>
  );
}

export function StateBadge({ status }) {
  const icon =
    status === "COMPLETED" ? <CheckCircle2 size={11} /> : status === "FAILED" ? <XCircle size={11} /> : status === "WAITING_FOR_APPROVAL" ? <ShieldAlert size={11} /> : status === "RETRYING" ? <AlertTriangle size={11} /> : ["QUEUED", "PLANNING", "VALIDATING_PLAN", "RUNNING", "VERIFYING", "CHECKPOINTING", "RESUMING", "DIAGNOSING", "RECOVERING"].includes(status) ? <Loader2 size={11} className="spin" /> : <Clock size={11} />;
  return (
    <span className={`badge ${statusTone(status)}`}>
      {icon}
      {String(status ?? "UNKNOWN").replaceAll("_", " ")}
    </span>
  );
}

export function RiskBadge({ risk }) {
  return <span className={`badge ${riskTone(risk)}`}>{risk ?? "LOW"}</span>;
}

export function StatCard({ label, value, hint, icon, tone }) {
  return (
    <div className="kpi">
      <div className="kpi-label">
        {icon}
        {label}
      </div>
      <div className="kpi-value" style={tone ? { color: tone } : undefined}>
        {value}
      </div>
      {hint ? <div className="kpi-hint">{hint}</div> : null}
    </div>
  );
}

export function Panel({ title, icon, actions, children, bodyClass = "" }) {
  return (
    <section className="panel">
      <div className="panel-head">
        <div className="panel-title">
          {icon}
          {title}
        </div>
        {actions ? <div className="row" style={{ gap: 8 }}>{actions}</div> : null}
      </div>
      <div className={bodyClass || "panel-body"}>{children}</div>
    </section>
  );
}

export function EmptyState({ title, description, action }) {
  return (
    <div className="empty">
      <div style={{ fontWeight: 600, color: "var(--text)", marginBottom: 6 }}>{title}</div>
      <div style={{ lineHeight: 1.6 }}>{description}</div>
      {action ? <div style={{ marginTop: 14 }}>{action}</div> : null}
    </div>
  );
}

export function ProgressBar({ value, tone, label }) {
  const width = Math.max(0, Math.min(100, Math.round((value ?? 0) * 100)));
  return (
    <div style={{ display: "grid", gap: 6 }}>
      {label ? (
        <div className="between" style={{ fontSize: 11.5 }}>
          <span className="dim">{label}</span>
          <span className="mono">{width}%</span>
        </div>
      ) : null}
      <div className={`progress ${tone ?? ""}`}>
        <span style={{ width: `${width}%` }} />
      </div>
    </div>
  );
}

export function ErrorNote({ children }) {
  if (!children) return null;
  return (
    <div className="badge tone-red" style={{ borderRadius: 8, padding: "8px 11px", whiteSpace: "normal", lineHeight: 1.5, display: "block" }}>
      {children}
    </div>
  );
}

export function ExecutionRow({ execution }) {
  return (
    <tr>
      <td>
        <Link href={`/executions/${execution.id}`} className="link mono" style={{ fontSize: 11.5 }}>
          {execution.id}
        </Link>
        <div className="dim" style={{ marginTop: 4, maxWidth: 420, fontSize: 11.5 }}>
          {execution.task.length > 120 ? `${execution.task.slice(0, 120)}…` : execution.task}
        </div>
      </td>
      <td>
        <StateBadge status={execution.status} />
      </td>
      <td>
        <span className="dim">{execution.taskType?.replaceAll("_", " ")}</span>
        <div className="dim" style={{ fontSize: 11 }}>
          {execution.mode}
        </div>
      </td>
      <td>
        <RiskBadge risk={execution.riskLevel} />
      </td>
      <td className="mono" style={{ fontSize: 11.5 }}>
        {execution.retries ?? 0} / {execution.verificationRuns ?? 0}
      </td>
      <td className="mono" style={{ fontSize: 11.5 }} title={formatDateTime(execution.createdAt)}>
        {timeAgo(execution.createdAt)}
      </td>
      <td>
        <Link href={`/executions/${execution.id}`} className="btn btn-sm">
          Trace <ArrowUpRight size={12} />
        </Link>
      </td>
    </tr>
  );
}

export function Spinner({ label = "Loading" }) {
  return (
    <div className="row" style={{ color: "var(--muted)", fontSize: 12.5 }}>
      <Loader2 size={15} className="spin" />
      {label}…
    </div>
  );
}

/** Tiny markdown renderer for harness-generated reports (headings, tables, lists, code, quotes). Escapes HTML first. */
export function Markdown({ text }) {
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const inline = (s) => esc(s).replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>").replace(/_([^_]+)_/g, "<i>$1</i>");
  const lines = String(text || "").split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith("```")) {
      const buf = [];
      i++;
      while (i < lines.length && !lines[i].startsWith("```")) buf.push(lines[i++]);
      out.push(`<pre>${esc(buf.join("\n"))}</pre>`);
    } else if (l.startsWith("|")) {
      const rows = [];
      while (i < lines.length && lines[i].startsWith("|")) rows.push(lines[i++]);
      i--;
      const cells = (r) => r.replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
      const head = cells(rows[0]);
      const body = rows.slice(2).map(cells);
      out.push(`<table><thead><tr>${head.map((h) => `<th>${inline(h)}</th>`).join("")}</tr></thead><tbody>${body.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`).join("")}</tbody></table>`);
    } else if (/^#{1,3} /.test(l)) {
      const n = l.match(/^#+/)[0].length;
      out.push(`<h${n}>${inline(l.replace(/^#+ /, ""))}</h${n}>`);
    } else if (l.startsWith("> ")) out.push(`<blockquote>${inline(l.slice(2))}</blockquote>`);
    else if (/^\s*- /.test(l)) out.push(`<ul><li>${inline(l.replace(/^\s*- /, ""))}</li></ul>`);
    else if (l.startsWith("<details") || l.startsWith("</details") || l.startsWith("<summary")) continue;
    else if (l.trim()) out.push(`<p>${inline(l)}</p>`);
  }
  return <div className="md" dangerouslySetInnerHTML={{ __html: out.join("") }} />;
}
