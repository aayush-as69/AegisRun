"use client";

import { CheckCircle2, Cloud, Download, FlaskConical, KeyRound, Server, ShieldCheck, Terminal } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { Badge, ErrorNote, Panel, Spinner } from "@/components/ui";
import { formatDateTime, formatNumber, riskTone, timeAgo } from "@/lib/format";
import { getJson, postJson } from "@/lib/client";

export default function SettingsView() {
  const [integrations, setIntegrations] = useState(null);
  const [settings, setSettings] = useState(null);
  const [executions, setExecutions] = useState([]);
  const [error, setError] = useState("");
  const [probe, setProbe] = useState({});
  const [busy, setBusy] = useState("");

  async function load() {
    try {
      const [integrationPayload, settingsPayload, executionPayload] = await Promise.all([
        getJson("/api/integrations"),
        getJson("/api/settings"),
        getJson("/api/executions"),
      ]);
      setIntegrations(integrationPayload);
      setSettings(settingsPayload);
      setExecutions(executionPayload.executions.slice(0, 8));
      setError("");
    } catch (err) {
      setError(err.message);
    }
  }

  useEffect(() => {
    load();
  }, []);

  async function runProbe(provider) {
    setBusy(provider);
    try {
      const payload = await postJson("/api/integrations", { provider });
      setProbe((current) => ({ ...current, [provider]: payload }));
    } catch (err) {
      setProbe((current) => ({ ...current, [provider]: { ok: false, error: err.message } }));
    } finally {
      setBusy("");
    }
  }

  if (!integrations || !settings) {
    return <div className="panel"><div className="panel-body">{error ? <ErrorNote>{error}</ErrorNote> : <Spinner label="Loading configuration" />}</div></div>;
  }

  const tools = { tools: settings.tools, sandbox: settings.sandbox };
  const crust = integrations.status.crustdata;
  const olo = integrations.status.olostep;
  const providerMode = (p) => (p.simulated ? "mock" : p.configured ? "live" : "unconfigured");
  const crustdataTools = settings.tools.filter((t) => t.name.startsWith("crustdata_"));
  const olostepTools = settings.tools.filter((t) => t.name.startsWith("olostep_"));
  const sb = settings.sandbox;

  return (
    <>
      <div>
        <h1 className="page-title">Integrations &amp; settings</h1>
        <p className="page-sub">
          Provider credentials are read server-side from environment variables and are never returned to the browser. Integration
          probes run through the same adapter used by the harness and are labelled mock or live.
        </p>
      </div>

      {error ? <ErrorNote>{error}</ErrorNote> : null}

      <div className="split">
        <Panel title="Model providers" icon={<KeyRound size={14} />}>
          <div style={{ display: "grid", gap: 12 }}>
            {settings.providers.map((adapter) => (
              <div key={adapter.id} className="kpi" style={{ display: "grid", gap: 6 }}>
                <div className="between">
                  <div style={{ fontWeight: 600 }}>{adapter.label}</div>
                  <Badge tone={providerMode(adapter) === "live" ? "tone-green" : providerMode(adapter) === "unconfigured" ? "tone-amber" : "tone-blue"}>{providerMode(adapter)}</Badge>
                </div>
                <div className="row dim" style={{ fontSize: 11 }}>
                  <span className="mono">{adapter.models?.[0]}</span>
                  <span>·</span>
                  <span>{adapter.simulated ? "scripted deterministic model (measures the harness, not an LLM)" : adapter.configured ? "credentials detected" : `set ${adapter.envVars?.[0]} to enable`}</span>
                </div>
              </div>
            ))}
            <div className="hint">
              Supported environment variables: <span className="mono">OPENAI_API_KEY</span>, <span className="mono">OPENAI_BASE_URL</span>,{" "}
              <span className="mono">OPENAI_MODEL</span>, <span className="mono">GEMINI_API_KEY</span>, <span className="mono">GEMINI_MODEL</span>.
            </div>
          </div>
        </Panel>

        <Panel title="Sandbox boundary" icon={<Server size={14} />} actions={<Badge tone={sb.isolatedExecution ? "tone-green" : "tone-amber"}>{sb.isolatedExecution ? "isolated" : "DEGRADED"}</Badge>}>
          <div style={{ display: "grid", gap: 9, fontSize: 12.5 }}>
            <div className="between"><span className="dim">active backend</span><span className="mono">{sb.backend}</span></div>
            <div className="between"><span className="dim">network isolation</span><span className="mono">{sb.networkIsolation}</span></div>
            <div className="between"><span className="dim">rlimits (prlimit)</span><Badge tone={sb.rlimits ? "tone-green" : "tone-amber"}>{sb.rlimits ? "available" : "unavailable"}</Badge></div>
            <div className="between"><span className="dim">command execution</span><span className="mono">argv allowlist, no shell</span></div>
            <div className="between"><span className="dim">timeouts</span><span className="mono">{sb.limits?.commandTimeoutMs}</span></div>
            <div className="between"><span className="dim">memory / CPU</span><span className="mono">{sb.limits?.memoryMb} MB / {sb.limits?.cpuSeconds}s</span></div>
            <div className="between"><span className="dim">output cap</span><span className="mono">{formatNumber(sb.limits?.maxOutputChars)} chars</span></div>
            <div className="between"><span className="dim">environment</span><span className="mono">scrubbed allowlist</span></div>
          </div>
          <div className="hint" style={{ marginTop: 12, lineHeight: 1.6 }}>
            {sb.note} The harness reports its real isolation level and never claims more than is active. See docs/security/threat-model.md for residual risks.
          </div>
        </Panel>
      </div>

      <div className="split">
        <Panel title="Crustdata" icon={<Cloud size={14} />} actions={<Badge tone={crust.configured ? "tone-green" : "tone-amber"}>{crust.mode}</Badge>}>
          <div style={{ display: "grid", gap: 10 }}>
            <div className="hint">
              Endpoint <span className="mono">{crust.baseUrl}</span> · API version <span className="mono">{crust.apiVersion}</span> · key{" "}
              <span className="mono">CRUSTDATA_API_KEY</span> {crust.configured ? "detected" : "absent (deterministic fixtures, labelled mock)"}. Retries with backoff and honours rate limits.
              Agents may only call it for tasks classified as needing structured company or people intelligence.
            </div>
            <div className="tag-list">
              {crustdataTools.map((t) => <span key={t.name} className="badge mono" style={{ fontSize: 10.5 }}>{t.name}</span>)}
            </div>
            <div className="row">
              <button className="btn btn-sm" onClick={() => runProbe("crustdata")} disabled={busy === "crustdata"}>{busy === "crustdata" ? "Probing…" : "Probe connectivity"}</button>
              {probe.crustdata ? <Badge tone={probe.crustdata.ok ? "tone-green" : "tone-red"}>{probe.crustdata.ok ? (probe.crustdata.mock ? "mock" : "live") : "error"}</Badge> : null}
            </div>
            {probe.crustdata ? <pre className="code" style={{ maxHeight: 110 }}>{probe.crustdata.ok ? `${probe.crustdata.mock ? "mock" : "live"} · ${probe.crustdata.latencyMs}ms` : `${probe.crustdata.errorClass ? `[${probe.crustdata.errorClass}] ` : ""}${probe.crustdata.error}`}</pre> : null}
          </div>
        </Panel>

        <Panel title="Olostep" icon={<FlaskConical size={14} />} actions={<Badge tone={olo.configured ? "tone-green" : "tone-amber"}>{olo.mode}</Badge>}>
          <div style={{ display: "grid", gap: 10 }}>
            <div className="hint">
              Key <span className="mono">OLOSTEP_API_KEY</span> {olo.configured ? "detected" : "absent (deterministic fixtures, labelled mock)"}. Scraped content is stripped,
              neutralised against prompt injection and wrapped as untrusted data before it reaches the model context.
            </div>
            <div className="tag-list">
              {olostepTools.map((t) => <span key={t.name} className="badge mono" style={{ fontSize: 10.5 }}>{t.name}</span>)}
            </div>
            <div className="row">
              <button className="btn btn-sm" onClick={() => runProbe("olostep")} disabled={busy === "olostep"}>{busy === "olostep" ? "Probing…" : "Probe connectivity"}</button>
              {probe.olostep ? <Badge tone={probe.olostep.ok ? "tone-green" : "tone-red"}>{probe.olostep.ok ? (probe.olostep.mock ? "mock" : "live") : "error"}</Badge> : null}
            </div>
            {probe.olostep ? <pre className="code" style={{ maxHeight: 110 }}>{probe.olostep.ok ? `${probe.olostep.mock ? "mock" : "live"} · ${probe.olostep.latencyMs}ms` : `${probe.olostep.errorClass ? `[${probe.olostep.errorClass}] ` : ""}${probe.olostep.error}`}</pre> : null}
            <div className="hint">Probes are operator actions, not agent actions. Agent calls are recorded in the usage ledger below and in the execution trace.</div>
          </div>
        </Panel>
      </div>

      <Panel title={`Tool registry (${tools.tools.length})`} icon={<Terminal size={14} />} bodyClass="">
        <div style={{ overflowX: "auto" }}>
          <table className="table">
            <thead><tr><th>Tool</th><th>Risk</th><th>Permission</th><th>Environment</th><th>Timeout</th><th>Description</th></tr></thead>
            <tbody>
              {tools.tools.map((tool) => (
                <tr key={tool.name}>
                  <td className="mono" style={{ fontSize: 11.5 }}>{tool.name}</td>
                  <td><Badge tone={riskTone(tool.risk)}>{tool.risk}</Badge></td>
                  <td className="mono dim" style={{ fontSize: 11 }}>{(tool.permissions || []).join(", ")}</td>
                  <td className="mono dim" style={{ fontSize: 11 }}>{tool.environment}</td>
                  <td className="mono">{tool.timeoutMs}ms</td>
                  <td className="hint" style={{ maxWidth: 420 }}>{tool.description}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>

      <div className="split">
        <Panel title="Permission matrix" icon={<ShieldCheck size={14} />}>
          <div style={{ display: "grid", gap: 12 }}>
            {Object.entries(settings.modes).map(([key, description]) => (
              <div key={key} className="row" style={{ gap: 7, alignItems: "flex-start" }}>
                <Badge tone={key === "autonomous" ? "tone-violet" : key === "observe" ? "tone-blue" : "tone-green"}>{key}</Badge>
                <span className="hint">{description}</span>
              </div>
            ))}
            <div style={{ display: "grid", gap: 10, borderTop: "1px solid var(--line-soft)", paddingTop: 10 }}>
              {Object.entries(settings.profiles).map(([key, profile]) => (
                <div key={key}>
                  <div className="between" style={{ fontSize: 12 }}>
                    <span style={{ fontWeight: 600 }}>{key}</span>
                    <span className="hint" style={{ textAlign: "right" }}>{profile.description}</span>
                  </div>
                  <div className="tag-list" style={{ marginTop: 5 }}>
                    {profile.permissions.map((grant) => <span key={grant} className="badge mono" style={{ fontSize: 10.5 }}>{grant}</span>)}
                  </div>
                </div>
              ))}
            </div>
            <div className="hint">Risk is argument-aware: editing configuration files or deleting anything escalates to HIGH regardless of the tool&apos;s base risk. CRITICAL actions are always human-gated.</div>
          </div>
        </Panel>

        <Panel title="Retry & verification policy" icon={<ShieldCheck size={14} />}>
          <div style={{ display: "grid", gap: 9, fontSize: 12.5 }}>
            <div className="between"><span className="dim">default retry limit</span><span className="mono">{settings.retryPolicy.defaultRetryLimit} (max {settings.retryPolicy.maxRetryLimit})</span></div>
            <div className="between" style={{ alignItems: "flex-start" }}><span className="dim">backoff</span><span className="mono" style={{ textAlign: "right", maxWidth: 280 }}>{settings.retryPolicy.backoff}</span></div>
            <div className="between"><span className="dim">never retried</span><span className="mono">{settings.retryPolicy.noRetryFor.join(", ")}</span></div>
            <div className="between" style={{ alignItems: "flex-start" }}><span className="dim">repeated failures</span><span className="mono" style={{ textAlign: "right", maxWidth: 280 }}>{settings.retryPolicy.repeatedFailureDetection}</span></div>
            <div className="between"><span className="dim">protected tests</span><span className="mono">existing tests cannot be edited to pass</span></div>
            <div className="between"><span className="dim">acceptance gate</span><span className="mono">independent verifiers, exit codes</span></div>
            <div className="between"><span className="dim">audit chain</span><span className="mono">SHA-256 hash chained, verified</span></div>
          </div>
        </Panel>
      </div>

      <Panel title="Integration usage ledger (from audited tool calls)" icon={<CheckCircle2 size={14} />} bodyClass="">
        {integrations.ledger.length === 0 ? (
          <div className="panel-body dim" style={{ fontSize: 12 }}>No integration calls recorded yet.</div>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table className="table">
              <thead><tr><th>Provider</th><th>Operation</th><th>Status</th><th>Mode</th><th>Latency</th><th>Execution</th><th>When</th></tr></thead>
              <tbody>
                {integrations.ledger.map((row) => (
                  <tr key={row.id}>
                    <td>{row.provider}</td>
                    <td className="mono" style={{ fontSize: 11 }}>{row.operation}</td>
                    <td><Badge tone={row.status === "ok" ? "tone-green" : row.status === "denied" ? "tone-amber" : "tone-red"}>{row.status}</Badge></td>
                    <td><Badge tone={row.mock ? "tone-amber" : "tone-green"}>{row.mock ? "mock" : "live"}</Badge></td>
                    <td className="mono">{row.latencyMs != null ? `${row.latencyMs}ms` : "—"}{row.attempts > 1 ? ` · ${row.attempts} attempts` : ""}</td>
                    <td>{row.executionId ? <Link href={`/executions/${row.executionId}`} className="link mono" style={{ fontSize: 10.5 }}>{row.executionId}</Link> : <span className="dim">—</span>}</td>
                    <td className="dim" style={{ fontSize: 11 }}>{timeAgo(row.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <Panel title="Audit export" icon={<Download size={14} />} bodyClass="">
        <table className="table">
          <thead><tr><th>Execution</th><th>Status</th><th>Audit chain</th><th>Created</th><th>Export</th></tr></thead>
          <tbody>
            {executions.map((execution) => (
              <tr key={execution.id}>
                <td><Link href={`/executions/${execution.id}`} className="link mono" style={{ fontSize: 11 }}>{execution.id}</Link></td>
                <td><Badge tone={execution.status === "COMPLETED" ? "tone-green" : execution.status === "FAILED" ? "tone-red" : "tone-blue"}>{execution.status}</Badge></td>
                <td className="mono dim" style={{ fontSize: 10.5 }}>hash-chained · verified on export</td>
                <td className="dim" style={{ fontSize: 11 }}>{formatDateTime(execution.createdAt)}</td>
                <td><a className="btn btn-sm" href={`/api/executions/${execution.id}/audit`}><Download size={12} /> JSON</a></td>
              </tr>
            ))}
            {executions.length === 0 ? <tr><td colSpan={5} className="dim">No executions recorded.</td></tr> : null}
          </tbody>
        </table>
      </Panel>
    </>
  );
}


