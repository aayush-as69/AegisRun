// AegisRun JavaScript SDK.
//
// Two transports over ONE engine:
//   local  (default)  calls the harness in this process: same orchestrator, queue, worker and sandbox the server uses.
//                     Needs DATABASE_URL and a sandbox. Can import a local directory as the workspace.
//   remote (baseUrl)  calls a running AegisRun server's HTTP API with an API token. Workspaces must be registered ids.
//
//   const harness = new AegisRun({ provider: "mock", policy: "approval-required" });
//   const ex = await harness.run({ task: "Diagnose and repair the failing tests", workspace: "./repo",
//                                  verification: { required: ["pytest"] }, onApproval: (a) => "approve" });
//   console.log(ex.status);   // COMPLETED only if the acceptance gate passed
import os from "node:os";
import fs from "node:fs";
import { resolvePolicy } from "./config.js";

const TERMINAL = new Set(["COMPLETED", "FAILED", "CANCELLED", "BUDGET_EXCEEDED"]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class AegisRun {
  /**
   * @param {object} o
   * @param {string} o.provider            required unless every run() passes one; "mock" must be explicit
   * @param {string} [o.model]
   * @param {string|object} [o.policy]     read-only | approval-required | restricted | research | {mode, profile}
   * @param {"docker"|"unsafe-process"} [o.sandbox]  unsafe-process also needs allowUnsafeSandbox: true (dev only)
   * @param {boolean} [o.allowUnsafeSandbox]
   * @param {string} [o.baseUrl]           remote mode
   * @param {string} [o.token]             API token for remote mode
   */
  constructor(o = {}) {
    this.o = { policy: "approval-required", sandbox: "docker", ...o };
    this.remote = Boolean(o.baseUrl);
    if (this.remote && !o.token) throw new Error("remote mode needs an API token");
    if (!this.remote) {
      if (o.sandbox === "unsafe-process") {
        if (!o.allowUnsafeSandbox) throw new Error("sandbox 'unsafe-process' runs on the host without isolation; pass allowUnsafeSandbox: true to acknowledge (development only)");
        process.env.AEGIS_SANDBOX = "unsafe-process";
        process.env.AEGIS_ALLOW_UNSAFE_SANDBOX = "1";
      } else if (o.sandbox && o.sandbox !== "docker") throw new Error(`unknown sandbox '${o.sandbox}'`);
    }
    this._engine = null;
    this._worker = null;
  }

  // ------------------------------------------------------------------ engine plumbing (local)
  async engine() {
    if (this.remote) throw new Error("not available in remote mode");
    if (!this._engine) {
      const [orchestrator, worker, events, queue, verify, chain, db] = await Promise.all([
        import("../lib/harness/orchestrator.js"),
        import("../lib/harness/worker.js"),
        import("../lib/harness/events.js"),
        import("../lib/harness/queue.js"),
        import("../lib/harness/verify.js"),
        import("../lib/harness/chain.js"),
        import("../db/index.js"),
      ]);
      this._engine = { orchestrator, worker, events, queue, verify, chain, pool: db.pool };
    }
    return this._engine;
  }

  async startWorker({ concurrency = 2 } = {}) {
    const e = await this.engine();
    if (!this._worker) this._worker = e.worker.createWorker({ concurrency, pollMs: 100 }).start();
    return this._worker;
  }

  /** Stop this instance's worker. endPool=false keeps the process-wide database pool open for other users. */
  async close({ endPool = true } = {}) {
    if (this._worker) await this._worker.stop({ graceMs: 5000 });
    if (endPool) await globalThis.__aegisMcp?.closeAll?.().catch(() => {});
    this._worker = null;
    if (this._engine && endPool) await this._engine.pool.end().catch(() => {});
    this._engine = null;
  }

  async http(method, url, body) {
    const res = await fetch(new URL(url, this.o.baseUrl), {
      method,
      headers: { Authorization: `Bearer ${this.o.token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`${method} ${url}: ${res.status} ${payload.error || ""}`.trim());
    return payload;
  }

  // ------------------------------------------------------------------ execution API
  /**
   * Create and (by default) wait for an execution.
   * @param {object} r
   * @param {string} r.task
   * @param {string} r.workspace          local directory path (local mode) or registered workspace id
   * @param {{commands?: string[], required?: string[]}} [r.verification]
   * @param {(approval) => "approve"|"reject"|{decision, note}|Promise<...>} [r.onApproval]  local mode, while waiting
   * @param {(event) => void} [r.onEvent]  local mode: live events
   * @param {boolean} [r.wait=true]
   */
  async run(r) {
    const provider = r.provider || this.o.provider;
    if (!provider) throw new Error("provider is required (pass 'mock' explicitly for the simulated provider)");
    if (!r.task || typeof r.task !== "string") throw new Error("task is required");
    const pol = resolvePolicy(r.policy || this.o.policy);
    const common = {
      task: r.task, provider, model: r.model || this.o.model, mode: pol.mode, profile: pol.profile,
      verifyCommands: r.verification?.commands || [], requiredValidators: r.verification?.required || [],
      install: Boolean(r.verification?.install), verifyTimeoutMs: r.verification?.timeoutSeconds ? r.verification.timeoutSeconds * 1000 : undefined,
      tokenBudget: r.budgets?.contextTokens, maxTotalTokens: r.budgets?.maxTotalTokens, retryLimit: r.retry?.limit,
      backoffBaseMs: r.retry?.backoffMs, approvalTimeoutMs: r.approvals?.timeoutMinutes ? r.approvals.timeoutMinutes * 60000 : undefined,
      protectedPaths: r.protectedPaths || [],
      fallbacks: r.fallbacks || this.o.fallbacks, routing: r.routing || this.o.routing, mcpServers: r.mcpServers || this.o.mcpServers || [],
    };
    if (this.remote) {
      const created = await this.http("POST", "/api/executions", { ...common, workspace: r.workspace });
      return r.wait === false ? { id: created.id, status: "QUEUED" } : this.waitRemote(created.id, r);
    }
    const e = await this.engine();
    const isDir = r.workspace && (/^(github:|https:\/\/github\.com\/)/.test(r.workspace) || (fs.existsSync(r.workspace) && fs.statSync(r.workspace).isDirectory()));
    const id = await e.orchestrator.createExecution({
      ...common,
      ...(isDir ? { sourceDir: r.workspace } : { workspace: r.workspace }),
      createdBy: `local:${os.userInfo().username}`,
    });
    await e.orchestrator.submitExecution(id, { idempotencyKey: r.idempotencyKey });
    if (r.wait === false) return { id, status: "QUEUED" };
    await this.startWorker();
    return this.waitLocal(id, r);
  }

  async waitLocal(id, { onApproval, onEvent, timeoutMs = 60 * 60 * 1000 } = {}) {
    const e = await this.engine();
    const unsub = onEvent ? e.events.subscribe(id, onEvent) : null;
    const handled = new Set();
    const t0 = Date.now();
    try {
      for (;;) {
        const ex = await e.orchestrator.getExecution(id);
        if (TERMINAL.has(ex.status) || ex.status === "PAUSED") return this.result(id);
        if (onApproval) {
          for (const a of await this.pendingApprovals(id)) {
            if (handled.has(a.id)) continue;
            handled.add(a.id);
            const d = await onApproval(a);
            const dec = typeof d === "string" ? { decision: d } : d || {};
            if (dec.decision) await this.decide(a.id, dec.decision, dec.note || "", dec.modifiedArgs || null);
          }
        }
        if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${id}`);
        await sleep(250);
      }
    } finally {
      unsub?.();
    }
  }

  async waitRemote(id, { timeoutMs = 60 * 60 * 1000 } = {}) {
    const t0 = Date.now();
    for (;;) {
      const d = await this.http("GET", `/api/executions/${id}`);
      if (TERMINAL.has(d.execution.status) || d.execution.status === "PAUSED") return { id, status: d.execution.status, error: d.execution.error || null, report: d.execution.report, transitions: d.execution.transitions };
      if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${id}`);
      await sleep(1000);
    }
  }

  /** Summary of an execution: state, reason, acceptance verdict, transitions, verification of the last round. */
  async result(id) {
    if (this.remote) {
      const d = (await this.http("GET", `/api/executions/${id}`)).execution;
      return { id, status: d.status, error: d.error || null, report: d.report, transitions: d.transitions };
    }
    const e = await this.engine();
    const ex = await e.orchestrator.getExecution(id);
    if (!ex) throw new Error(`execution ${id} not found`);
    const acc = (await e.pool.query("select payload from events where execution_id=$1 and type='acceptance.evaluated' order by seq desc limit 1", [id])).rows[0]?.payload || null;
    const transitions = (await e.orchestrator.transitionsFor(id)).map((t) => ({ from: t.fromState, to: t.toState, reason: t.reason, actor: t.actor, at: t.at }));
    return {
      id, status: ex.status, error: ex.error || null, task: ex.task, workspace: ex.workspace, provider: ex.provider, model: ex.model,
      retries: ex.retryCount, tokens: { in: ex.tokensIn, out: ex.tokensOut }, acceptance: acc, transitions, report: ex.report || null, runDir: ex.runDir,
    };
  }

  async status(id) {
    if (this.remote) return (await this.http("GET", `/api/executions/${id}`)).execution;
    return (await this.engine()).orchestrator.getExecution(id);
  }

  async list({ limit = 20 } = {}) {
    if (this.remote) return (await this.http("GET", "/api/executions")).executions.slice(0, limit);
    const e = await this.engine();
    return (await e.pool.query("select id, status, workspace, provider, task, created_at from executions order by created_at desc limit $1", [limit])).rows;
  }

  async events(id, { after = 0 } = {}) {
    if (this.remote) return (await this.http("GET", `/api/executions/${id}`)).events.filter((x) => x.seq > after);
    return (await this.engine()).events.listEvents(id, after);
  }

  async pause(id) {
    return this.remote ? this.http("POST", `/api/executions/${id}/control`, { action: "pause" }) : (await this.engine()).orchestrator.pauseExecution(id);
  }
  async resume(id) {
    return this.remote ? this.http("POST", `/api/executions/${id}/control`, { action: "resume" }) : (await this.engine()).orchestrator.resumeExecution(id);
  }
  async cancel(id, reason = "cancelled via SDK") {
    return this.remote ? this.http("POST", `/api/executions/${id}/control`, { action: "cancel", reason }) : (await this.engine()).orchestrator.cancelExecution(id, reason);
  }

  async checkpoints(id) {
    if (this.remote) return (await this.http("GET", `/api/executions/${id}`)).checkpoints;
    return (await this.engine()).orchestrator.listCheckpoints(id);
  }

  /** Restore a PAUSED execution's workspace to a checkpoint; it continues from there on resume(). */
  async rollback(id, checkpointId) {
    if (this.remote) return this.http("POST", `/api/executions/${id}/control`, { action: "rollback", checkpointId });
    return (await this.engine()).orchestrator.rollbackExecution(id, checkpointId, { name: `local:${os.userInfo().username}` });
  }

  /** New execution continuing from a checkpoint (default: the latest). Queued; call waitLocal(id) or run a worker. */
  async fork(id, { checkpointId, provider, model } = {}) {
    if (this.remote) return this.http("POST", `/api/executions/${id}/fork`, { checkpointId, provider, model });
    const e = await this.engine();
    const f = await e.orchestrator.forkExecution(id, checkpointId || null, { createdBy: `local:${os.userInfo().username}`, provider, model });
    await e.orchestrator.submitExecution(f.id);
    return f;
  }

  // ------------------------------------------------------------------ git workflows (local transport)
  async gitflow() {
    if (!this._gitflow) this._gitflow = await import("../lib/harness/gitflow.js");
    return this._gitflow;
  }

  /** Files changed relative to the original import, with line counts. */
  async changes(id) {
    if (this.remote) return (await this.http("GET", `/api/executions/${id}/diff`)).files;
    const ex = await (await this.engine()).orchestrator.getExecution(id);
    if (!ex) throw new Error(`execution ${id} not found`);
    return (await this.gitflow()).changes(ex.runDir);
  }

  /** Binary-safe unified diff (whole change, or one file). */
  async patch(id, file = null) {
    if (this.remote) return (await this.http("GET", `/api/executions/${id}/diff${file ? `?file=${encodeURIComponent(file)}` : ""}`)).patch;
    const ex = await (await this.engine()).orchestrator.getExecution(id);
    if (!ex) throw new Error(`execution ${id} not found`);
    return (await this.gitflow()).patch(ex.runDir, file);
  }

  /** Apply a COMPLETED execution's change to the local directory it was imported from (optionally branch + commit). */
  async apply(id, { branch = null, commit = false, message = null } = {}) {
    const e = await this.engine();
    const ex = await e.orchestrator.getExecution(id);
    if (!ex) throw new Error(`execution ${id} not found`);
    const res = (await this.gitflow()).applyToSource({ execution: ex, branch, commit, message });
    await e.events.emit(id, "workspace.applied_to_source", { source: res.source, branch: res.branch, commit: res.commit, files: (res.files || []).map((f) => `${f.status} ${f.path}`) });
    return res;
  }

  /** Pull-request title and body built from the recorded evidence. */
  async prBody(id) {
    const r = await this.result(id);
    const ex = await (await this.engine()).orchestrator.getExecution(id);
    return (await this.gitflow()).prBody({ execution: ex, files: await this.changes(id), acceptance: r.acceptance, transitions: r.transitions });
  }

  /** Tool registry (built-in, plugin and MCP manifests) and MCP server status. */
  async tools({ health = false } = {}) {
    if (this.remote) return this.http("GET", `/api/tools${health ? "?health=1" : ""}`);
    const reg = await import("../lib/harness/tool-registry.js");
    const { getMcpManager } = await import("../lib/harness/mcp.js");
    const plugins = await reg.loadPlugins();
    const m = await getMcpManager();
    return { tools: reg.listToolManifests(), plugins, mcp: m ? { servers: m.describe(), ...(health ? { health: await m.health() } : {}) } : null };
  }

  async pendingApprovals(id) {
    if (this.remote) return (await this.http("GET", "/api/approvals?status=pending")).approvals.filter((a) => !id || a.executionId === id);
    const e = await this.engine();
    const q = id ? ["select * from approvals where status='pending' and execution_id=$1 order by created_at", [id]] : ["select * from approvals where status='pending' order by created_at", []];
    return (await e.pool.query(...q)).rows.map((a) => ({ id: a.id, executionId: a.execution_id, tool: a.tool, args: a.args, risk: a.risk, reason: a.reason, command: a.command, files: a.files, consequences: a.consequences, actionHash: a.action_hash }));
  }

  async decide(approvalId, decision, note = "", modifiedArgs = null) {
    if (this.remote) return this.http("POST", `/api/approvals/${approvalId}`, { decision, note, modifiedArgs });
    return (await this.engine()).orchestrator.decideApproval(approvalId, decision, note, modifiedArgs, { id: `local:${os.userInfo().username}`, name: `local:${os.userInfo().username}` });
  }

  /** Re-run verification on an execution's workspace now (read-only check; records nothing, changes no state). */
  async verify(id) {
    const e = await this.engine();
    const ex = await e.orchestrator.getExecution(id);
    if (!ex) throw new Error(`execution ${id} not found`);
    const vault = ex.vault?.dir && fs.existsSync(ex.vault.dir) ? { dir: ex.vault.dir, label: `${id}_check${Date.now().toString(36)}` } : null;
    return e.verify.runVerification({ root: ex.runDir, config: ex.config || {}, vault });
  }

  async plan({ task, workspace, provider, model }) {
    const e = await this.engine();
    const isDir = workspace && fs.existsSync(workspace) && fs.statSync(workspace).isDirectory();
    return e.orchestrator.previewPlan({ task, provider: provider || this.o.provider, model: model || this.o.model, ...(isDir ? { sourceDir: workspace } : { workspace }) });
  }

  /** Audit export with integrity verdict. format: "json" (one document) or "jsonl" (one event per line). */
  async exportAudit(id, { format = "json" } = {}) {
    const e = await this.engine();
    const chain = await e.events.rawChain(id);
    const integrity = e.chain.verifyChain(chain.map((c) => ({ ...c, executionId: id })));
    if (format === "jsonl") return [JSON.stringify({ type: "aegisrun.audit.header", executionId: id, integrity, exportedAt: new Date().toISOString() }), ...chain.map((c) => JSON.stringify(c))].join("\n") + "\n";
    const ex = await e.orchestrator.getExecution(id);
    const { report, runDir, ...execution } = ex;
    return JSON.stringify({ format: "aegisrun-audit-v1", exportedAt: new Date().toISOString(), integrity, execution, transitions: await e.orchestrator.transitionsFor(id), eventChain: chain }, null, 2);
  }
}

export { loadConfig, findConfig, validateConfig, POLICIES, TEMPLATE } from "./config.js";
export default AegisRun;
