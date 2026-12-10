"use client";

import { useEffect, useMemo, useState } from "react";
import { Download, FileDiff, Columns2, Rows3 } from "lucide-react";
import { getJson } from "@/lib/client";
import { Badge, ErrorNote, Spinner } from "./ui";

/** Parse a unified diff for one file into rows with old/new line numbers. */
function parseHunks(text) {
  const rows = [];
  let o = 0;
  let n = 0;
  for (const line of text.split("\n")) {
    if (line.startsWith("@@")) {
      const m = /@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)/.exec(line);
      if (m) {
        o = +m[1];
        n = +m[2];
        rows.push({ kind: "hunk", text: line });
      }
      continue;
    }
    if (!rows.length || line.startsWith("diff --git") || line.startsWith("index ") || line.startsWith("--- ") || line.startsWith("+++ ")) continue;
    if (line.startsWith("+")) rows.push({ kind: "add", n: n++, text: line.slice(1) });
    else if (line.startsWith("-")) rows.push({ kind: "del", o: o++, text: line.slice(1) });
    else if (line.startsWith("\\")) rows.push({ kind: "meta", text: line });
    else if (line.startsWith(" ")) rows.push({ kind: "ctx", o: o++, n: n++, text: line.slice(1) });
    // anything else (the empty string after the final newline) is not a diff line
  }
  return rows;
}

/** Pair deletions with additions for the side-by-side view. */
function toSplit(rows) {
  const out = [];
  for (let i = 0; i < rows.length; ) {
    const r = rows[i];
    if (r.kind === "del" || r.kind === "add") {
      const dels = [];
      const adds = [];
      while (rows[i]?.kind === "del") dels.push(rows[i++]);
      while (rows[i]?.kind === "add") adds.push(rows[i++]);
      for (let k = 0; k < Math.max(dels.length, adds.length); k++) out.push({ left: dels[k] || null, right: adds[k] || null });
      continue;
    }
    out.push(r.kind === "ctx" ? { left: r, right: r } : { full: r });
    i++;
  }
  return out;
}

const STATUS = { A: ["added", "tone-green"], M: ["modified", "tone-blue"], D: ["deleted", "tone-red"], R: ["renamed", "tone-violet"] };

export default function DiffViewer({ executionId, verifications = [] }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState(null);
  const [fileDiff, setFileDiff] = useState("");
  const [split, setSplit] = useState(false);

  useEffect(() => {
    let off = false;
    getJson(`/api/executions/${executionId}/diff`)
      .then((d) => {
        if (off) return;
        setData(d);
        setSelected(d.files[0]?.path ?? null);
      })
      .catch((e) => !off && setError(e.message));
    return () => {
      off = true;
    };
  }, [executionId]);

  useEffect(() => {
    if (!selected) return;
    let off = false;
    getJson(`/api/executions/${executionId}/diff?file=${encodeURIComponent(selected)}`)
      .then((d) => !off && setFileDiff(d.patch))
      .catch((e) => !off && setError(e.message));
    return () => {
      off = true;
    };
  }, [executionId, selected]);

  const rows = useMemo(() => parseHunks(fileDiff), [fileDiff]);
  const splitRows = useMemo(() => toSplit(rows), [rows]);
  const lastRound = useMemo(() => {
    // attempt 0 is the baseline; the highest attempt is the round the acceptance gate judged
    const vs = verifications.filter((v) => (v.attempt ?? 0) > 0);
    const max = Math.max(0, ...vs.map((v) => v.attempt));
    return vs.filter((v) => v.attempt === max);
  }, [verifications]);

  if (error) return <ErrorNote>{error}</ErrorNote>;
  if (!data) return <Spinner label="Computing changes" />;
  if (!data.files.length) return <p className="hint">No file changes relative to the original workspace.</p>;

  const total = data.files.reduce((a, f) => ({ add: a.add + f.additions, del: a.del + f.deletions }), { add: 0, del: 0 });

  return (
    <div className="diff-container" style={{ display: "grid", gap: 12 }}>
      <div className="between" style={{ flexWrap: "wrap", gap: 8 }}>
        <div className="row" style={{ gap: 8 }}>
          <FileDiff size={14} />
          <span>
            {data.files.length} file(s) · <span className="green">+{total.add}</span> <span className="red">−{total.del}</span>
          </span>
          {lastRound.length ? (
            <span className="row" style={{ gap: 4 }}>
              {lastRound.map((v) => (
                <Badge key={v.id || v.kind} tone={v.passed ? "tone-green" : "tone-red"}>{v.kind}</Badge>
              ))}
            </span>
          ) : null}
        </div>
        <div className="row" style={{ gap: 6 }}>
          <button className="btn btn-sm" onClick={() => setSplit((s) => !s)} aria-pressed={split} title="Toggle side-by-side">
            {split ? <Rows3 size={12} /> : <Columns2 size={12} />} {split ? "Unified" : "Side by side"}
          </button>
          <a className="btn btn-sm" href={`/api/executions/${executionId}/diff?format=patch`}>
            <Download size={12} /> Patch
          </a>
        </div>
      </div>
      <div className="diff-layout">
        <ul className="diff-files" aria-label="Changed files">
          {data.files.map((f) => {
            const [label, tone] = STATUS[f.status] || [f.status, ""];
            return (
              <li key={f.path}>
                <button className={`diff-file ${selected === f.path ? "active" : ""}`} onClick={() => setSelected(f.path)} title={f.from ? `${f.from} → ${f.path}` : f.path}>
                  <Badge tone={tone}>{label}</Badge>
                  <span className="mono diff-path">{f.path}</span>
                  <span className="mono dim">{f.binary ? "bin" : `+${f.additions} −${f.deletions}`}</span>
                </button>
              </li>
            );
          })}
        </ul>
        <div className="diff-body" role="region" aria-label={`Diff of ${selected}`}>
          {!split ? (
            <table className="diff-table mono">
              <colgroup>
                <col style={{ width: 44 }} />
                <col style={{ width: 44 }} />
                <col />
              </colgroup>
              <tbody>
                {rows.map((r, i) =>
                  r.kind === "hunk" || r.kind === "meta" ? (
                    <tr key={i} className="diff-hunk"><td colSpan={3}>{r.text}</td></tr>
                  ) : (
                    <tr key={i} className={`diff-${r.kind}`}>
                      <td className="diff-ln">{r.o ?? ""}</td>
                      <td className="diff-ln">{r.n ?? ""}</td>
                      <td className="diff-code">{r.kind === "add" ? "+" : r.kind === "del" ? "−" : " "}{r.text}</td>
                    </tr>
                  ),
                )}
              </tbody>
            </table>
          ) : (
            <table className="diff-table diff-split mono">
              <colgroup>
                <col style={{ width: 44 }} />
                <col />
                <col style={{ width: 44 }} />
                <col />
              </colgroup>
              <tbody>
                {splitRows.map((r, i) =>
                  r.full ? (
                    <tr key={i} className="diff-hunk"><td colSpan={4}>{r.full.text}</td></tr>
                  ) : (
                    <tr key={i}>
                      <td className="diff-ln">{r.left?.o ?? ""}</td>
                      <td className={`diff-code ${r.left ? (r.left.kind === "del" ? "diff-del" : "") : "diff-empty"}`}>{r.left?.text ?? ""}</td>
                      <td className="diff-ln">{r.right?.n ?? ""}</td>
                      <td className={`diff-code ${r.right ? (r.right.kind === "add" ? "diff-add" : "") : "diff-empty"}`}>{r.right?.text ?? ""}</td>
                    </tr>
                  ),
                )}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
}
