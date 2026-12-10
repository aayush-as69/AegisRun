"use client";

import { AlertTriangle, Bot, CheckCircle2, Eye, Fingerprint, Gauge, Play, ShieldCheck, Sparkles, Terminal } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Badge, ErrorNote, Panel } from "@/components/ui";
import { getJson, postJson } from "@/lib/client";

const MODE_ICONS = { observe: Eye, assisted: ShieldCheck, autonomous: Sparkles };

const TASK_PRESETS = {
  repo: "Inspect this repository, identify all relevant failures, determine their root causes, implement safe fixes, run the test suite, and produce a final report.",
  diagnose: "Inspect this repository and explain why its tests fail. Do not modify any files; report root causes with evidence.",
  intel:
    "Evaluate the developer infrastructure company at example-devtools.test. Gather structured company information and hiring signals with Crustdata, research its official technical documentation and public engineering resources with Olostep, then generate a verified technical intelligence report.",
};

export default function NewExecution() {
  const router = useRouter();
  const [meta, setMeta] = useState(null);
  const [form, setForm] = useState({
    task: TASK_PRESETS.repo,
    workspace: "demo-repo",
    mode: "assisted",
    profile: "standard",
    provider: "mock",
    model: "",
    retryLimit: 4,
    tokenBudget: 12000,
    verificationCommands: "",
    malformedFirst: false,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    Promise.all([getJson("/api/workspaces"), getJson("/api/settings")])
      .then(([workspaces, settings]) => {
        setMeta({ workspaces: workspaces.workspaces, providers: settings.providers, profiles: settings.profiles, modes: settings.modes, sandbox: settings.sandbox });
      })
      .catch((err) => setError(err.message));
  }, []);

  function update(key, value) {
    setForm((current) => ({ ...current, [key]: value }));
  }

  async function submit() {
    setBusy(true);
    setError("");
    try {
      const payload = await postJson("/api/executions", {
        task: form.task,
        workspace: form.workspace,
        mode: form.mode,
        profile: form.profile,
        provider: form.provider,
        model: form.model || undefined,
        retryLimit: form.retryLimit,
        tokenBudget: form.tokenBudget,
        malformedFirst: form.malformedFirst,
        verifyCommands: form.verificationCommands
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean),
      });
      router.push(`/executions/${payload.execution.id}`);
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }

  const selectedAdapter = meta?.providers?.find((provider) => provider.id === form.provider);

  return (
    <>
      <div>
        <h1 className="page-title">New execution</h1>
        <p className="page-sub">
          The harness — not the model — owns planning validation, sandboxing, permissions, retries and final verification. Choose a
          mode and permission profile; critical operations are always human-gated.
        </p>
      </div>

      {error ? <ErrorNote>{error}</ErrorNote> : null}

      <div className="split">
        <Panel title="Task definition" icon={<Terminal size={14} />}>
          <div style={{ display: "grid", gap: 14 }}>
            <div className="field">
              <label className="label" htmlFor="task">Natural-language developer task</label>
              <textarea id="task" className="textarea" style={{ minHeight: 150 }} value={form.task} onChange={(event) => update("task", event.target.value)} />
              <div className="tag-list">
                <button className="btn btn-sm" onClick={() => setForm((f) => ({ ...f, task: TASK_PRESETS.repo, workspace: "demo-repo", profile: "standard", mode: "autonomous" }))}>Repo repair</button>
                <button className="btn btn-sm" onClick={() => setForm((f) => ({ ...f, task: TASK_PRESETS.diagnose, workspace: "demo-repo", profile: "strict", mode: "observe" }))}>Read-only diagnosis</button>
                <button className="btn btn-sm" onClick={() => setForm((f) => ({ ...f, task: TASK_PRESETS.intel, workspace: "research-sandbox", profile: "research", mode: "autonomous" }))}>Crustdata + Olostep intel</button>
              </div>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
              <div className="field">
                <label className="label" htmlFor="workspace">Workspace</label>
                <select id="workspace" className="select" value={form.workspace} onChange={(event) => update("workspace", event.target.value)}>
                  {(meta?.workspaces ?? []).map((workspace) => (
                    <option key={workspace.id} value={workspace.id}>
                      {workspace.title}
                    </option>
                  ))}
                </select>
                <p className="hint">
                  {(() => {
                    const w = meta?.workspaces?.find((x) => x.id === form.workspace);
                    return w ? `${w.kind} · ${w.files} files · copied into an isolated run directory` : "Authorized fixture workspaces only";
                  })()}
                </p>
              </div>
              <div className="field">
                <label className="label" htmlFor="provider">Model provider</label>
                <select id="provider" className="select" value={form.provider} onChange={(event) => update("provider", event.target.value)}>
                  {(meta?.providers ?? []).map((provider) => (
                    <option key={provider.id} value={provider.id} disabled={!provider.configured}>
                      {provider.label} — {provider.simulated ? "simulated" : provider.configured ? "live" : `unconfigured (set ${provider.envVars?.[0]})`}
                    </option>
                  ))}
                </select>
                <p className="hint">Model id (optional) — currently {selectedAdapter?.models?.[0] ?? "—"}</p>
                <input className="input" placeholder={selectedAdapter?.models?.[0] ?? "model id"} value={form.model} onChange={(event) => update("model", event.target.value)} />
              </div>
            </div>

            <div className="field">
              <span className="label">Execution mode</span>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: 10 }}>
                {[
                  { key: "observe", title: "Observe", copy: meta?.modes?.observe || "Read-only inspection. Anything above LOW risk is denied." },
                  { key: "assisted", title: "Assisted", copy: meta?.modes?.assisted || "Every operation above LOW risk pauses for human approval." },
                  { key: "autonomous", title: "Autonomous", copy: meta?.modes?.autonomous || "LOW and MEDIUM run under policy; HIGH/CRITICAL always require approval." },
                ].map((mode) => {
                  const Icon = MODE_ICONS[mode.key];
                  const active = form.mode === mode.key;
                  return (
                    <button
                      key={mode.key}
                      onClick={() => update("mode", mode.key)}
                      style={{
                        textAlign: "left",
                        padding: 12,
                        borderRadius: 11,
                        border: `1px solid ${active ? "rgba(109,125,255,0.55)" : "var(--line)"}`,
                        background: active ? "rgba(109,125,255,0.1)" : "var(--panel-2)",
                        color: "inherit",
                        cursor: "pointer",
                      }}
                    >
                      <div className="row" style={{ gap: 7, fontWeight: 600, fontSize: 12.5 }}>
                        <Icon size={13} /> {mode.title}
                        {active ? <CheckCircle2 size={12} style={{ marginLeft: "auto", color: "#a7b1ff" }} /> : null}
                      </div>
                      <div className="hint" style={{ marginTop: 6 }}>{mode.copy}</div>
                    </button>
                  );
                })}
              </div>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 12 }}>
              <div className="field">
                <label className="label" htmlFor="profile">Permission profile</label>
                <select id="profile" className="select" value={form.profile} onChange={(event) => update("profile", event.target.value)}>
                  <option value="strict">strict</option>
                  <option value="standard">standard</option>
                  <option value="research">research</option>
                </select>
                <p className="hint">{meta?.profiles?.[form.profile]?.description}</p>
              </div>
              <div className="field">
                <label className="label" htmlFor="retries">Retry limit</label>
                <input id="retries" type="number" min="0" max="8" className="input" value={form.retryLimit} onChange={(event) => update("retryLimit", Number(event.target.value))} />
              </div>
              <div className="field">
                <label className="label" htmlFor="budget">Token budget</label>
                <input id="budget" type="number" min="800" max="200000" step="1000" className="input" value={form.tokenBudget} onChange={(event) => update("tokenBudget", Number(event.target.value))} />
              </div>
            </div>

            <div className="field">
              <label className="label" htmlFor="verification">Optional verification commands (one per line)</label>
              <textarea
                id="verification"
                className="textarea"
                style={{ minHeight: 74 }}
                placeholder="python -m pytest -q&#10;python -m pyflakes ."
                value={form.verificationCommands}
                onChange={(event) => update("verificationCommands", event.target.value)}
              />
              <p className="hint">Custom commands run in the sandbox under the same argv policy. Anything disallowed is recorded as denied — never silently skipped.</p>
            </div>

            <label className="row" style={{ gap: 9, fontSize: 12.5, cursor: "pointer" }}>
              <input type="checkbox" checked={form.malformedFirst} onChange={(event) => update("malformedFirst", event.target.checked)} disabled={form.provider !== "mock"} />
              <span>Make the mock model emit malformed tool calls first, to demonstrate harness rejection and recovery</span>
            </label>

            <div className="between">
              <div className="row" style={{ gap: 8 }}>
                <Badge tone="tone-blue"><Fingerprint size={11} /> hash-chained audit</Badge>
                <Badge tone="tone-violet"><Gauge size={11} /> context compaction</Badge>
                <Badge tone="tone-green"><ShieldCheck size={11} /> deterministic verification</Badge>
              </div>
              <button className="btn btn-primary" onClick={submit} disabled={busy || form.task.trim().length < 12}>
                <Play size={13} /> {busy ? "Submitting…" : "Start execution"}
              </button>
            </div>
          </div>
        </Panel>

        <div style={{ display: "grid", gap: 16, alignContent: "start" }}>
          <Panel title="What will happen" icon={<Bot size={14} />}>
            <ol style={{ margin: 0, paddingLeft: 18, display: "grid", gap: 9, fontSize: 12.5, color: "var(--muted)", lineHeight: 1.55 }}>
              <li>Classify the task, complexity and risk.</li>
              <li>Generate a plan using only registered tools; unregistered tools are rejected.</li>
              <li>Provision an isolated copy of the workspace and retrieve relevant long-term memory.</li>
              <li>Capture a baseline: which tests already fail, so protected tests cannot be edited to pass.</li>
              <li>Inspect the workspace through confined read tools.</li>
              <li>Diagnose failures from real pytest, import, lint and config output.</li>
              <li>Apply edits; recover with diagnosis, backoff and repeat-failure detection.</li>
              <li>Pause for human approval of risky actions, bound to a hash of the exact arguments.</li>
              <li>Verify independently (tests, syntax, imports, lint, config, git-diff protected files) and write the evidence report.</li>
            </ol>
          </Panel>

          <Panel title="Safety interlocks" icon={<AlertTriangle size={14} />}>
            <div style={{ display: "grid", gap: 9, fontSize: 12.5, color: "var(--muted)", lineHeight: 1.55 }}>
              <div>Path traversal and symlink escapes are rejected before any filesystem call.</div>
              <div>Existing tests are protected: edits to make them pass are blocked and flagged.</div>
              <div>Child processes get a scrubbed environment; secrets never reach the model or sandbox.</div>
              <div>Network access is a separate permission and always requires approval; scraped text is neutralised and wrapped as untrusted.</div>
              <div>Approvals are bound to an argument hash; modifying arguments issues a fresh approval for the new hash.</div>
              <div>
                Sandbox:{" "}
                <span className={`mono ${meta?.sandbox?.isolatedExecution ? "green" : "amber"}`}>
                  {meta?.sandbox ? `${meta.sandbox.backend}${meta.sandbox.isolatedExecution ? "" : " (DEGRADED)"}` : "checking…"}
                </span>
              </div>
            </div>
          </Panel>
        </div>
      </div>
    </>
  );
}
