"use client";

import { Activity, Filter, Play, PlusCircle, Terminal } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { Badge, EmptyState, ErrorNote, ExecutionRow, Panel, Spinner } from "@/components/ui";
import { getJson, postJson } from "@/lib/client";

export default function ExecutionsList() {
  const router = useRouter();
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [taskFilter, setTaskFilter] = useState("all");
  const [busy, setBusy] = useState("");
  const [workflows, setWorkflows] = useState([]);

  async function load() {
    try {
      const payload = await getJson("/api/executions");
      setData(payload);
      setError("");
    } catch (err) {
      setError(err.message);
    }
  }

  useEffect(() => {
    load();
    getJson("/api/demo").then((payload) => setWorkflows(payload.workflows ?? [])).catch(() => {});
    const timer = setInterval(load, 5000);
    return () => clearInterval(timer);
  }, []);

  async function runDemo(workflow) {
    setBusy(workflow);
    try {
      const payload = await postJson("/api/demo", { workflow });
      router.push(`/executions/${payload.execution.id}`);
    } catch (err) {
      setError(err.message);
      setBusy("");
    }
  }

  const rows = useMemo(() => {
    if (!data) return [];
    return data.executions.filter((execution) => {
      if (statusFilter !== "all" && execution.status !== statusFilter) return false;
      if (taskFilter !== "all" && execution.taskType !== taskFilter) return false;
      return true;
    });
  }, [data, statusFilter, taskFilter]);

  const taskTypes = data ? [...new Set(data.executions.map((execution) => execution.taskType))] : [];

  return (
    <>
      <div className="between">
        <div>
          <h1 className="page-title">Executions</h1>
          <p className="page-sub">
            Every run is persisted with its plan, sandboxed tool calls, verification exit codes, approval decisions and a
            hash-chained audit log. Open a run to watch it execute live.
          </p>
        </div>
        <div className="row">
          <button className="btn btn-sm" onClick={() => runDemo("repo")} disabled={Boolean(busy)}>
            <Play size={12} /> {busy === "repo" ? "Starting…" : "Diagnosis demo"}
          </button>
          <button className="btn btn-sm" onClick={() => runDemo("approval")} disabled={Boolean(busy)}>
            <Play size={12} /> {busy === "approval" ? "Starting…" : "Approval demo"}
          </button>
          <Link href="/new" className="btn btn-primary btn-sm">
            <PlusCircle size={12} /> New execution
          </Link>
        </div>
      </div>

      {error ? <ErrorNote>{error}</ErrorNote> : null}

      <Panel
        title="Execution store"
        icon={<Activity size={14} />}
        bodyClass=""
        actions={
          <>
            <span className="row" style={{ gap: 6 }}>
              <Filter size={12} style={{ color: "var(--muted)" }} />
              <select className="select" style={{ width: 150 }} value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)}>
                <option value="all">All states</option>
                {["CREATED", "QUEUED", "PLANNING", "RUNNING", "WAITING_FOR_APPROVAL", "DIAGNOSING", "RETRYING", "VERIFYING", "PAUSED", "COMPLETED", "FAILED", "CANCELLED", "BUDGET_EXCEEDED"].map((status) => (
                  <option key={status} value={status}>{status.replaceAll("_", " ")}</option>
                ))}
              </select>
              <select className="select" style={{ width: 180 }} value={taskFilter} onChange={(event) => setTaskFilter(event.target.value)}>
                <option value="all">All task types</option>
                {taskTypes.map((type) => (
                  <option key={type} value={type}>{String(type).replaceAll("_", " ")}</option>
                ))}
              </select>
            </span>
            <Badge>{rows.length} shown</Badge>
          </>
        }
      >
        {!data ? (
          <div className="panel-body"><Spinner label="Loading executions" /></div>
        ) : rows.length === 0 ? (
          <div className="panel-body">
            <EmptyState
              title="No executions match this filter"
              description="Launch a demo workflow or submit a task to generate a real, inspectable execution."
              action={<Link href="/new" className="btn btn-sm"><Terminal size={12} /> Submit a task</Link>}
            />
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
                {rows.map((execution) => (
                  <ExecutionRow key={execution.id} execution={execution} />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      {workflows.length > 0 ? (
        <Panel title="Demonstration workflows" icon={<Play size={14} />}>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(230px, 1fr))", gap: 12 }}>
            {workflows.map((workflow) => (
              <div key={workflow.key} className="kpi" style={{ display: "grid", gap: 8 }}>
                <div style={{ fontWeight: 600, fontSize: 12.5 }}>{workflow.label}</div>
                <div className="row" style={{ gap: 6 }}>
                  <Badge tone="tone-violet">{workflow.mode}</Badge>
                  <Badge>{workflow.workspace}</Badge>
                </div>
                <button className="btn btn-sm" onClick={() => runDemo(workflow.key)} disabled={Boolean(busy)}>
                  <Play size={12} /> {busy === workflow.key ? "Starting…" : "Launch"}
                </button>
              </div>
            ))}
          </div>
        </Panel>
      ) : null}
    </>
  );
}
