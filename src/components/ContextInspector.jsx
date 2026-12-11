"use client";

import { useEffect, useMemo, useState } from "react";
import { Bar, BarChart, CartesianGrid, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Badge, EmptyState, ErrorNote, Spinner } from "@/components/ui";
import { formatNumber } from "@/lib/format";
import { getJson } from "@/lib/client";

// One colour per section, stable across calls.
const PALETTE = ["#6d7dff", "#22c3a6", "#f5a524", "#ff6070", "#b48cff", "#4cc3ff", "#9bd36a", "#ff8fc7", "#c9a26b", "#7f8aa3", "#e2e86b", "#5fd4c4", "#ff9f5a", "#a3b1ff", "#d78bff", "#8a93a8"];

export default function ContextInspector({ executionId, live }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [sel, setSel] = useState(null);

  useEffect(() => {
    let alive = true;
    const load = () =>
      getJson(`/api/executions/${executionId}/context`)
        .then((d) => alive && (setData(d), setError("")))
        .catch((e) => alive && setError(e.message));
    load();
    const t = live ? setInterval(load, 4000) : null;
    return () => {
      alive = false;
      if (t) clearInterval(t);
    };
  }, [executionId, live]);

  const profiled = useMemo(() => (data?.calls || []).filter((c) => c.context), [data]);
  const keys = useMemo(() => {
    const seen = new Map();
    for (const c of profiled) for (const s of c.context.sections) if (!seen.has(s.key)) seen.set(s.key, s.label);
    return [...seen.entries()];
  }, [profiled]);
  const color = (k) => PALETTE[keys.findIndex(([x]) => x === k) % PALETTE.length];

  if (error) return <ErrorNote>{error}</ErrorNote>;
  if (!data) return <Spinner label="Loading context profile" />;
  if (!data.calls.length) return <EmptyState title="No model calls yet" description="Each model call's context appears here as soon as it is made." />;
  if (!profiled.length) return <EmptyState title="No context profiles for this execution" description="It was recorded before the Context Inspector existed. New executions are profiled on every model call." />;

  const chart = profiled.map((c, i) => ({ n: i + 1, seq: c.seq, method: c.method, ...Object.fromEntries(c.context.sections.map((s) => [s.key, s.tokens])) }));
  const current = profiled.find((c) => c.seq === sel) || profiled[profiled.length - 1];
  const cx = current.context;
  const peak = Math.max(...profiled.map((c) => c.context.total));

  return (
    <div className="ctx">
      <div className="row" style={{ gap: 8, flexWrap: "wrap", marginBottom: 12 }}>
        <Badge tone="tone-blue">{data.calls.length} model call{data.calls.length === 1 ? "" : "s"}</Badge>
        <Badge>context budget {data.budget ? formatNumber(data.budget) : "n/a"} tokens</Badge>
        <Badge>peak {formatNumber(peak)} tokens sent</Badge>
        <Badge tone={data.compactions.length ? "tone-violet" : ""}>{data.compactions.length} compaction{data.compactions.length === 1 ? "" : "s"}</Badge>
        {profiled[0]?.simulated ? <Badge tone="tone-amber">simulated model</Badge> : null}
      </div>

      <div style={{ height: 230 }}>
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={chart} margin={{ top: 6, right: 8, left: -12, bottom: 0 }} onClick={(e) => e?.activePayload?.[0] && setSel(e.activePayload[0].payload.seq)}>
            <CartesianGrid stroke="#1b202a" vertical={false} />
            <XAxis dataKey="n" stroke="#626b81" tick={{ fontSize: 10 }} tickLine={false} />
            <YAxis stroke="#626b81" tick={{ fontSize: 10 }} tickLine={false} />
            <Tooltip
              contentStyle={{ background: "#0d1016", border: "1px solid #1e2431", borderRadius: 10, fontSize: 11.5 }}
              labelFormatter={(n) => `call ${n} · ${chart[n - 1]?.method}`}
              formatter={(v, k) => [`${formatNumber(v)} tokens`, keys.find(([x]) => x === k)?.[1] || k]}
            />
            {data.budget ? <ReferenceLine y={data.budget} stroke="#ffb648" strokeDasharray="4 4" label={{ value: "budget", fill: "#ffb648", fontSize: 10, position: "insideTopRight" }} /> : null}
            {keys.map(([k]) => <Bar key={k} dataKey={k} stackId="ctx" fill={color(k)} cursor="pointer" />)}
          </BarChart>
        </ResponsiveContainer>
      </div>
      <div className="hint" style={{ margin: "6px 0 14px" }}>
        Each bar is one model call, stacked by what it was given. Click a bar to inspect it. The budget applies to the working context; the tool catalog
        and action ledger are sent on top of it. {data.note}
      </div>

      <div className="ctx-grid">
        <div className="ctx-calls" role="listbox" aria-label="Model calls">
          {profiled.map((c, i) => (
            <button key={c.seq} role="option" aria-selected={c.seq === current.seq} className={`ctx-call${c.seq === current.seq ? " on" : ""}`} onClick={() => setSel(c.seq)}>
              <span className="mono dim">{String(i + 1).padStart(2, "0")}</span>
              <span className="ctx-call-method">{c.method}</span>
              <span className="mono" style={{ marginLeft: "auto", fontSize: 11 }}>{formatNumber(c.context.total)}</span>
              {!c.ok ? <Badge tone="tone-red">error</Badge> : null}
            </button>
          ))}
        </div>

        <div className="ctx-detail">
          <div className="row" style={{ gap: 8, flexWrap: "wrap", marginBottom: 10 }}>
            <strong>{current.method}</strong>
            {cx.details.step ? <span className="dim">step {cx.details.step.idx} · {cx.details.step.title} ({cx.details.step.kind}){cx.details.attempt ? ` · attempt ${cx.details.attempt + 1}` : ""}</span> : null}
            <span className="dim mono" style={{ fontSize: 11 }}>event #{current.seq}</span>
          </div>
          <div className="ctx-stack" aria-hidden="true">
            {cx.sections.map((s) => <span key={s.key} style={{ flex: s.tokens, background: color(s.key) }} title={`${s.label}: ${s.tokens}`} />)}
          </div>
          <table className="table" style={{ marginTop: 10 }}>
            <thead><tr><th>Section</th><th>Tokens</th><th>Share</th><th>Items</th></tr></thead>
            <tbody>
              {cx.sections.map((s) => (
                <tr key={s.key}>
                  <td><span className="mode-dot" style={{ background: color(s.key) }} /> {s.label}</td>
                  <td className="mono">{formatNumber(s.tokens)}</td>
                  <td className="mono">{Math.round((s.tokens / cx.total) * 100)}%</td>
                  <td className="mono dim">{s.items ?? ""}</td>
                </tr>
              ))}
              <tr><td><strong>Total sent</strong></td><td className="mono"><strong>{formatNumber(cx.total)}</strong></td><td /><td /></tr>
            </tbody>
          </table>
          {current.usage ? <div className="hint" style={{ marginTop: 6 }}>Provider-reported usage: {formatNumber(current.usage.input)} in / {formatNumber(current.usage.output)} out{current.usage.estimated ? " (estimated)" : ""}.</div> : null}

          <dl className="kv" style={{ marginTop: 12 }}>
            <dt>Compacted history</dt>
            <dd>{cx.details.historySummaries ? `${cx.details.historySummaries} summary block(s) keeping ${cx.details.historyEvidenceRefs} evidence reference(s)` : <span className="dim">none — no compaction before this call</span>}</dd>
            <dt>Action ledger</dt>
            <dd>{cx.details.ledgerEntries ? `${cx.details.ledgerEntries} entries sent${cx.details.ledgerDropped ? `, ${cx.details.ledgerDropped} older entries not sent` : ""}${cx.details.compactedActionsInLedger ? `, ${cx.details.compactedActionsInLedger} with output compacted` : ""}` : <span className="dim">not sent with this call</span>}</dd>
            <dt>Retrieved memories</dt>
            <dd>{cx.details.retrievedMemories.length ? cx.details.retrievedMemories.map((m) => <Badge key={m.id}>{m.kind}{m.score != null ? ` · ${m.score}` : ""}</Badge>) : <span className="dim">none</span>}</dd>
            <dt>Tools offered</dt>
            <dd>{cx.details.toolsOffered.length ? <span className="mono" style={{ fontSize: 11 }}>{cx.details.toolsOffered.join(", ")}</span> : <span className="dim">not sent with this call</span>}</dd>
            <dt>Failure evidence</dt>
            <dd>{cx.details.failureEvidence ? <pre className="ctx-pre">{cx.details.failureEvidence}</pre> : <span className="dim">none</span>}</dd>
          </dl>
        </div>
      </div>

      {data.compactions.length ? (
        <>
          <h3 className="ctx-h">Compactions</h3>
          <table className="table">
            <thead><tr><th>Event</th><th>Before → after</th><th>Actions compacted</th><th>Preserved</th></tr></thead>
            <tbody>
              {data.compactions.map((c) => (
                <tr key={c.seq}>
                  <td className="mono">#{c.seq}</td>
                  <td className="mono">{formatNumber(c.before)} → {formatNumber(c.after)}</td>
                  <td className="mono">{c.compactedActions}</td>
                  <td style={{ fontSize: 11.5 }}>{c.preserved ? `${c.preserved.files} file refs · ${c.preserved.evidenceRefs} evidence refs · ${c.preserved.failedAttempts} failed attempts` : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : null}
    </div>
  );
}
