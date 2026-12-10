"use client";

import { Brain, Database, Layers, Plus, RefreshCw, Save, Search, Trash2 } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { Badge, EmptyState, ErrorNote, Panel, Spinner } from "@/components/ui";
import { formatDateTime, formatNumber, timeAgo } from "@/lib/format";
import { deleteJson, getJson, postJson } from "@/lib/client";

const KINDS = ["all", "issue", "decision", "validation", "repo_structure", "config", "task_summary"];
const WRITABLE_KINDS = ["decision", "config", "issue", "validation", "task_summary", "repo_structure"];

const KIND_TONE = {
  issue: "tone-red",
  decision: "tone-violet",
  validation: "tone-green",
  repo_structure: "tone-blue",
  config: "tone-cyan",
  task_summary: "",
};

export default function MemoryView() {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [kind, setKind] = useState("all");
  const [workspace, setWorkspace] = useState("all");
  const [busy, setBusy] = useState("");
  const [query, setQuery] = useState("");
  const [retrieved, setRetrieved] = useState(null);
  const [note, setNote] = useState({ workspace: "demo-repo", kind: "decision", content: "" });

  async function load() {
    try {
      const payload = await getJson(`/api/memory${workspace !== "all" ? `?workspace=${workspace}` : ""}`);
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspace]);

  async function remove(id) {
    setBusy(id);
    try {
      await deleteJson(`/api/memory?id=${id}`);
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  }

  async function addNote() {
    setBusy("add");
    try {
      await postJson("/api/memory", note);
      setNote((n) => ({ ...n, content: "" }));
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  }

  async function probe() {
    if (workspace === "all" || query.trim().length < 3) return;
    setBusy("probe");
    try {
      const payload = await getJson(`/api/memory?workspace=${workspace}&query=${encodeURIComponent(query)}`);
      setRetrieved(payload.retrieved ?? []);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  }

  if (!data) {
    return <div className="panel"><div className="panel-body">{error ? <ErrorNote>{error}</ErrorNote> : <Spinner label="Loading memory engine" />}</div></div>;
  }

  const memories = data.memories.filter((memory) => kind === "all" || memory.kind === kind);
  const compactions = data.compactions ?? [];
  const checkpoints = data.checkpoints ?? [];

  return (
    <>
      <div className="between">
        <div>
          <h1 className="page-title">Memory inspector</h1>
          <p className="page-sub">
            Short-term context is token-budgeted per step and compacted at 80% of budget. Long-term workspace memory persists root
            causes, decisions and validation evidence, so recovered or repeated runs do not start from zero.
          </p>
        </div>
        <button className="btn btn-sm" onClick={load}><RefreshCw size={12} /> Refresh</button>
      </div>

      {error ? <ErrorNote>{error}</ErrorNote> : null}

      <div className="split">
        <Panel title="Context compaction history" icon={<Layers size={14} />} bodyClass="">
          {compactions.length === 0 ? (
            <div className="panel-body"><EmptyState title="No compactions yet" description="When the context window nears its budget, completed observations are folded into summaries while unresolved failures, paths and evidence ids are preserved." /></div>
          ) : (
            <div style={{ overflowX: "auto" }}>
              <table className="table">
                <thead><tr><th>Execution</th><th>Before → after</th><th>Budget</th><th>Outputs folded</th><th>When</th></tr></thead>
                <tbody>
                  {compactions.map((c, i) => (
                    <tr key={`${c.executionId}-${i}`}>
                      <td><Link href={`/executions/${c.executionId}`} className="link mono" style={{ fontSize: 11 }}>{c.executionId}</Link></td>
                      <td className="mono">{formatNumber(c.before)} → {formatNumber(c.after)}</td>
                      <td className="mono">{formatNumber(c.budget)}</td>
                      <td className="mono">{c.compactedActions}</td>
                      <td className="dim" style={{ fontSize: 11 }}>{timeAgo(c.ts)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>

        <Panel title="Retrieval & lifecycle" icon={<Brain size={14} />}>
          <div style={{ display: "grid", gap: 10, fontSize: 12.5, lineHeight: 1.6, color: "var(--muted)" }}>
            <div><span style={{ color: "var(--text)", fontWeight: 600 }}>1. Build</span>: per step, the objective, current step, recent observations, unresolved failures and retrieved memories.</div>
            <div><span style={{ color: "var(--text)", fontWeight: 600 }}>2. Score</span>: memories are ranked by relevance to the task; only the top few enter the window.</div>
            <div><span style={{ color: "var(--text)", fontWeight: 600 }}>3. Compact</span>: at 80% of budget, completed observations are summarised; failures and evidence ids survive.</div>
            <div><span style={{ color: "var(--text)", fontWeight: 600 }}>4. Checkpoint</span>: state is persisted after every step so a run can resume after a restart.</div>
            <div><span style={{ color: "var(--text)", fontWeight: 600 }}>5. Persist</span>: root causes, decisions and validations are written to workspace memory below.</div>
          </div>
        </Panel>
      </div>

      <div className="split">
        <Panel title="Retrieval probe" icon={<Search size={14} />}>
          <div style={{ display: "grid", gap: 10 }}>
            <p className="hint">Pick a workspace in the filter below, then see exactly which memories a task with this wording would pull into its context window.</p>
            <div className="row">
              <input className="input" style={{ flex: 1 }} placeholder="e.g. fix the failing import in the inventory package" value={query} onChange={(e) => setQuery(e.target.value)} />
              <button className="btn btn-sm" onClick={probe} disabled={workspace === "all" || query.trim().length < 3 || busy === "probe"}>
                <Search size={12} /> Retrieve
              </button>
            </div>
            {workspace === "all" ? <div className="hint amber">Select a specific workspace in the filter below first.</div> : null}
            {retrieved ? (
              retrieved.length === 0 ? <div className="hint">No memory scored above the relevance threshold.</div> : (
                <div style={{ display: "grid", gap: 8 }}>
                  {retrieved.map((m) => (
                    <div key={m.id} className="tl-card">
                      <div className="tl-title">
                        <Badge tone={KIND_TONE[m.kind] ?? ""}>{m.kind}</Badge>
                        <span className="mono dim" style={{ fontSize: 10.5 }}>score {m.score}</span>
                      </div>
                      <div className="hint" style={{ marginTop: 6 }}>{m.content}</div>
                    </div>
                  ))}
                </div>
              )
            ) : null}
          </div>
        </Panel>

        <Panel title="Add a memory" icon={<Plus size={14} />}>
          <div style={{ display: "grid", gap: 10 }}>
            <div className="row">
              <select className="select" style={{ width: 170 }} value={note.workspace} onChange={(e) => setNote((n) => ({ ...n, workspace: e.target.value }))}>
                {data.workspaces.map((w) => <option key={w.id} value={w.id}>{w.title}</option>)}
              </select>
              <select className="select" style={{ width: 150 }} value={note.kind} onChange={(e) => setNote((n) => ({ ...n, kind: e.target.value }))}>
                {WRITABLE_KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
              </select>
            </div>
            <textarea className="textarea" style={{ minHeight: 70 }} placeholder="A durable fact the harness should remember for this workspace…" value={note.content} onChange={(e) => setNote((n) => ({ ...n, content: e.target.value }))} />
            <div className="row" style={{ justifyContent: "flex-end" }}>
              <button className="btn btn-primary btn-sm" onClick={addNote} disabled={busy === "add" || note.content.trim().length < 3}>
                <Save size={12} /> Save memory
              </button>
            </div>
          </div>
        </Panel>
      </div>

      <Panel
        title={`Persistent workspace memory (${memories.length})`}
        icon={<Database size={14} />}
        actions={
          <>
            <select className="select" style={{ width: 190 }} value={workspace} onChange={(event) => { setWorkspace(event.target.value); setRetrieved(null); }}>
              <option value="all">All workspaces</option>
              {data.workspaces.map((item) => <option key={item.id} value={item.id}>{item.title} ({item.memories})</option>)}
            </select>
            <select className="select" style={{ width: 150 }} value={kind} onChange={(event) => setKind(event.target.value)}>
              {KINDS.map((item) => <option key={item} value={item}>{item === "all" ? "All kinds" : item}</option>)}
            </select>
          </>
        }
        bodyClass=""
      >
        {memories.length === 0 ? (
          <div className="panel-body">
            <EmptyState title="No persistent memories yet" description="Run a repository repair: root causes, applied changes and validation evidence are written here with workspace scope." />
          </div>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table className="table">
              <thead>
                <tr><th>Kind</th><th>Memory</th><th>Workspace</th><th>Source</th><th>Created</th><th /></tr>
              </thead>
              <tbody>
                {memories.map((memory) => (
                  <tr key={memory.id}>
                    <td>
                      <Badge tone={KIND_TONE[memory.kind] ?? ""}>{memory.kind}</Badge>
                      {memory.tags?.includes("manual") ? <span className="badge tone-amber" style={{ marginLeft: 5 }}>manual</span> : null}
                    </td>
                    <td style={{ maxWidth: 620 }}>{memory.content}</td>
                    <td className="mono dim" style={{ fontSize: 10.5 }}>{memory.workspace}</td>
                    <td>
                      {memory.sourceExecution ? <Link href={`/executions/${memory.sourceExecution}`} className="link mono" style={{ fontSize: 10.5 }}>{memory.sourceExecution}</Link> : <span className="dim">—</span>}
                    </td>
                    <td className="dim" style={{ fontSize: 11 }} title={formatDateTime(memory.createdAt)}>{timeAgo(memory.createdAt)}</td>
                    <td>
                      <button className="btn btn-sm btn-danger" onClick={() => remove(memory.id)} disabled={busy === memory.id} aria-label="Delete memory">
                        <Trash2 size={12} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <Panel title={`Recent checkpoints (${checkpoints.length})`} icon={<Layers size={14} />} bodyClass="">
        {checkpoints.length === 0 ? (
          <div className="panel-body"><div className="dim" style={{ fontSize: 12 }}>No checkpoints yet. One is saved after every step and on completion.</div></div>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table className="table">
              <thead><tr><th>Execution</th><th>Kind</th><th>Step</th><th>Context tokens</th><th>When</th></tr></thead>
              <tbody>
                {checkpoints.slice(0, 15).map((c) => (
                  <tr key={c.id}>
                    <td><Link href={`/executions/${c.executionId}`} className="link mono" style={{ fontSize: 11 }}>{c.executionId}</Link></td>
                    <td><Badge>{c.kind}</Badge></td>
                    <td className="mono">{c.stepIdx != null ? c.stepIdx + 1 : "—"}</td>
                    <td className="mono">{formatNumber(c.tokenCount)}</td>
                    <td className="dim" style={{ fontSize: 11 }}>{timeAgo(c.createdAt)}</td>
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
