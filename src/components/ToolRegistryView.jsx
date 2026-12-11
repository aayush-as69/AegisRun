"use client";

import { useEffect, useMemo, useState } from "react";
import { Plug, Server, Wrench, RefreshCw } from "lucide-react";
import { Badge, ErrorNote, Panel, RiskBadge, Spinner } from "@/components/ui";
import { getJson } from "@/lib/client";

const SOURCE_TONE = { builtin: "", plugin: "tone-violet", mcp: "tone-blue" };
const STATE_TONE = { ready: "tone-green", down: "tone-red", stopped: "" };

export default function ToolRegistryView() {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState("all");
  const [busy, setBusy] = useState(false);

  async function load(health = false) {
    setBusy(true);
    try {
      setData(await getJson(`/api/tools${health ? "?health=1" : ""}`));
      setError("");
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    load();
  }, []);

  const tools = useMemo(() => (data?.tools || []).filter((t) => filter === "all" || t.source === filter), [data, filter]);
  const counts = useMemo(() => (data?.tools || []).reduce((a, t) => ({ ...a, [t.source]: (a[t.source] || 0) + 1 }), {}), [data]);

  return (
    <>
      <div className="between">
        <div>
          <h1 className="page-title">Tool registry</h1>
          <p className="page-sub">Every tool the harness can run, with the manifest that policy, dispatch and recovery rely on.</p>
        </div>
      </div>
      {error ? <ErrorNote>{error}</ErrorNote> : null}
      {!data ? (
        <Spinner label="Loading tools" />
      ) : (
        <div style={{ display: "grid", gap: 16 }}>
          <Panel
            title="MCP servers"
            icon={<Server size={14} />}
            actions={
              <button className="btn btn-sm" onClick={() => load(true)} disabled={busy}>
                <RefreshCw size={12} /> {busy ? "Checking…" : "Health check"}
              </button>
            }
            bodyClass=""
          >
            {!data.mcp ? (
              <div className="panel-body hint">No MCP servers registered. An operator registers them in the file named by AEGIS_MCP_CONFIG.</div>
            ) : data.mcp.error ? (
              <div className="panel-body"><ErrorNote>{data.mcp.error}</ErrorNote></div>
            ) : (
              <table className="table">
                <thead><tr><th>Server</th><th>State</th><th>Isolation</th><th>Credentials</th><th>Exposed tools</th><th>Withheld (not on allowlist)</th></tr></thead>
                <tbody>
                  {data.mcp.servers.map((s) => {
                    const h = data.mcp.health?.[s.name];
                    const state = h?.state || s.state;
                    return (
                      <tr key={s.name}>
                        <td className="mono">{s.name}{s.server?.version ? <span className="dim"> v{s.server.version}</span> : null}</td>
                        <td>
                          <Badge tone={STATE_TONE[state] || ""}>{state}</Badge>
                          {h?.pingMs !== undefined ? <span className="dim mono"> {h.pingMs} ms</span> : null}
                          {s.lastError || h?.error ? <div className="hint red">{h?.error || s.lastError}</div> : null}
                        </td>
                        <td>{s.isolation}{s.network ? " + network" : ", no network"}</td>
                        <td className="mono">{s.envKeys.join(", ") || "none"}</td>
                        <td className="mono">{s.tools.map((t) => t.split("__").pop()).join(", ") || "-"}{s.missing.length ? <div className="hint amber">missing on server: {s.missing.join(", ")}</div> : null}{s.flagged?.length ? <div className="hint amber">metadata withheld (suspected prompt injection): {s.flagged.join(", ")}</div> : null}</td>
                        <td className="mono dim">{s.notAllowed.join(", ") || "-"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </Panel>

          <Panel
            title={`Tools (${data.tools.length})`}
            icon={<Wrench size={14} />}
            actions={
              <div className="row" style={{ gap: 4 }} role="group" aria-label="Filter by source">
                {["all", "builtin", "plugin", "mcp"].map((f) => (
                  <button key={f} className={`btn btn-sm ${filter === f ? "btn-primary" : ""}`} onClick={() => setFilter(f)} aria-pressed={filter === f}>
                    {f}{f !== "all" ? ` (${counts[f] || 0})` : ""}
                  </button>
                ))}
              </div>
            }
            bodyClass=""
          >
            {data.plugins?.errors?.length ? (
              <div className="panel-body">
                <ErrorNote>Plugins that failed to load: {data.plugins.errors.map((e) => `${e.file} (${e.error})`).join("; ")}</ErrorNote>
              </div>
            ) : null}
            <table className="table">
              <thead><tr><th>Tool</th><th>Version</th><th>Source</th><th>Risk</th><th>Side effect</th><th>Retry-safe</th><th>Permissions</th><th>Timeout</th></tr></thead>
              <tbody>
                {tools.map((t) => (
                  <tr key={t.name}>
                    <td>
                      <div className="mono">{t.name}</div>
                      <div className="hint" style={{ maxWidth: 420 }}>{t.description}</div>
                    </td>
                    <td className="mono">{t.version}</td>
                    <td><Badge tone={SOURCE_TONE[t.source]}>{t.source === "plugin" ? <><Plug size={10} /> plugin</> : t.source}</Badge></td>
                    <td><RiskBadge risk={t.risk} /></td>
                    <td>{t.sideEffect}</td>
                    <td>{t.idempotent ? "yes" : <span className="amber" title="A retry after an interruption needs human reconciliation">no</span>}</td>
                    <td className="mono dim">{t.permissions.join(", ") || "-"}</td>
                    <td className="mono dim">{t.timeoutMs >= 1000 ? `${Math.round(t.timeoutMs / 1000)} s` : `${t.timeoutMs} ms`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Panel>
        </div>
      )}
    </>
  );
}
