// Model Context Protocol (MCP) integration: stdio transport, JSON-RPC 2.0.
//
// Servers are registered explicitly by an operator in a JSON file (AEGIS_MCP_CONFIG):
//
//   { "servers": { "docs": {
//       "command": ["node", "server.mjs"],      // argv, no shell
//       "isolation": "sandbox",                  // "sandbox" (default): run inside the sandbox image; "host": host process
//       "mountDir": "/opt/mcp/docs",             // sandbox only: mounted read-only at /mcp and used as working directory
//       "network": false,                        // sandbox only: give the container network access
//       "env": { "DOCS_TOKEN": "${env:DOCS_TOKEN}" },  // the ONLY environment the server gets (credential isolation)
//       "allowTools": ["search"],                // capability allowlist: nothing else is exposed, even if discovered
//       "tools": { "search": { "risk": "MEDIUM", "sideEffect": "none", "idempotent": true } },  // per-tool policy
//       "timeoutMs": 30000
//   } } }
//
// Defaults are conservative: risk HIGH (needs approval), sideEffect external, not idempotent. A server must also be
// enabled per execution (config.mcpServers) before its tools are offered to the model or callable.
// Every result is untrusted data: sanitised for prompt injection and wrapped before it reaches a model.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { registerTool, unregisterTool } from "./tool-registry.js";
import { sanitizeExternal, wrapUntrusted, scanInjection } from "./integrations/untrusted.js";
import { detectBackend, containerUser } from "./sandbox.js";
import { log } from "./util.js";

export const MCP_PROTOCOL_VERSION = "2024-11-05";
const MAX_LINE = 4 * 1024 * 1024;
const MAX_OUTPUT = 64 * 1024;

// ---------------------------------------------------------------- config

export function validateServerConfig(name, c) {
  const e = [];
  if (!/^[a-z0-9_-]{1,32}$/.test(name)) e.push("server name must match ^[a-z0-9_-]{1,32}$");
  if (!Array.isArray(c?.command) || !c.command.length || c.command.some((x) => typeof x !== "string" || x.includes("\0"))) e.push("command must be a non-empty argv array");
  if (c?.isolation !== undefined && !["sandbox", "host"].includes(c.isolation)) e.push("isolation must be 'sandbox' or 'host'");
  if (c?.mountDir !== undefined && (typeof c.mountDir !== "string" || !path.isAbsolute(c.mountDir))) e.push("mountDir must be an absolute path");
  if (!Array.isArray(c?.allowTools)) e.push("allowTools must be an array (an empty list exposes nothing)");
  for (const [k, v] of Object.entries(c?.env || {})) {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(k)) e.push(`env key '${k}' is invalid`);
    if (typeof v !== "string") e.push(`env '${k}' must be a string`);
  }
  for (const [t, p] of Object.entries(c?.tools || {})) {
    if (p.risk && !["LOW", "MEDIUM", "HIGH", "CRITICAL"].includes(p.risk)) e.push(`tools.${t}.risk invalid`);
    if (p.sideEffect && !["none", "workspace", "external"].includes(p.sideEffect)) e.push(`tools.${t}.sideEffect invalid`);
  }
  return e;
}

export function loadMcpConfig(file = process.env.AEGIS_MCP_CONFIG) {
  if (!file) return { servers: {} };
  const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  const errors = [];
  for (const [name, c] of Object.entries(cfg.servers || {})) for (const e of validateServerConfig(name, c)) errors.push(`${name}: ${e}`);
  if (errors.length) throw new Error(`invalid MCP config ${file}:\n  ${errors.join("\n  ")}`);
  return { servers: cfg.servers || {} };
}

/** Resolve "${env:NAME}" references. Nothing from the harness environment is passed unless referenced. */
export function resolveServerEnv(env = {}, source = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) out[k] = v.replace(/\$\{env:([A-Z_][A-Z0-9_]*)\}/g, (_, n) => source[n] ?? "");
  return out;
}

/** The exact process the harness starts for a server (pure; unit-tested). */
export function spawnSpecFor(name, c, { image = process.env.AEGIS_SANDBOX_IMAGE || "aegisrun-sandbox:latest", runtime = process.env.AEGIS_SANDBOX_RUNTIME || "" } = {}) {
  const env = resolveServerEnv(c.env);
  if ((c.isolation || "sandbox") === "host") {
    return { cmd: c.command[0], args: c.command.slice(1), env: { PATH: process.env.PATH || "", HOME: "/tmp", LANG: "C.UTF-8", ...env }, cwd: c.mountDir || process.cwd(), isolation: "host" };
  }
  const args = ["run", "-i", "--rm", "--name", `aegis-mcp-${name}-${crypto.randomBytes(4).toString("hex")}`, "--init"];
  if (runtime) args.push("--runtime", runtime);
  args.push(
    "--network", c.network ? "bridge" : "none",
    "--user", containerUser(), "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--read-only", "--ipc", "none",
    "--memory", `${c.memMb || 512}m`, "--memory-swap", `${c.memMb || 512}m`, "--cpus", "1", "--pids-limit", "64",
    "--tmpfs", "/tmp:rw,nosuid,nodev,mode=1777,size=64m", "-e", "HOME=/tmp",
  );
  // Values are passed through the docker client's environment (-e NAME without a value), never on the command line.
  for (const k of Object.keys(env)) args.push("-e", k);
  if (c.mountDir) args.push("-v", `${c.mountDir}:/mcp:ro`, "-w", "/mcp");
  args.push(image, ...c.command);
  return { cmd: "docker", args, env: { PATH: process.env.PATH || "", ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}), ...env }, cwd: process.cwd(), isolation: "sandbox", container: args[args.indexOf("--name") + 1] };
}

// ---------------------------------------------------------------- client

export class McpClient {
  constructor(name, config) {
    this.name = name;
    this.config = config;
    this.state = "stopped"; // stopped | starting | ready | down
    this.pending = new Map();
    this.nextId = 1;
    this.buf = "";
    this.serverInfo = null;
    this.stderr = "";
  }

  async start() {
    if (this.state === "ready") return;
    const iso = this.config.isolation || "sandbox";
    if (iso === "sandbox") {
      const sb = detectBackend();
      if (!sb.ready || sb.backend !== "docker") throw new Error(`MCP server '${this.name}' requires the docker sandbox (isolation: sandbox), which is unavailable: ${sb.reasons.join("; ") || sb.backend}`);
    }
    const spec = spawnSpecFor(this.name, this.config);
    this.spec = spec;
    this.state = "starting";
    this.proc = spawn(spec.cmd, spec.args, { cwd: spec.cwd, env: spec.env, stdio: ["pipe", "pipe", "pipe"], shell: false });
    this.proc.stdout.on("data", (d) => this.onData(d));
    this.proc.stderr.on("data", (d) => (this.stderr = (this.stderr + d.toString()).slice(-4000)));
    this.proc.on("exit", (code, sig) => this.onExit(code, sig));
    this.proc.on("error", (e) => this.onExit(null, null, e));
    const init = await this.request("initialize", { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "aegisrun", version: "1.0.0" } }, 20_000);
    this.serverInfo = init?.serverInfo || null;
    this.protocolVersion = init?.protocolVersion || null;
    this.notify("notifications/initialized", {});
    this.state = "ready";
  }

  onData(d) {
    this.buf += d.toString("utf8");
    if (this.buf.length > MAX_LINE) {
      this.kill(new Error("MCP server sent an oversized message"));
      return;
    }
    let i;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue; // not JSON-RPC (e.g. a stray log line): ignore
      }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(Object.assign(new Error(`MCP ${p.method} error ${msg.error.code}: ${String(msg.error.message).slice(0, 300)}`), { rpc: msg.error }));
        else p.resolve(msg.result);
      }
      // server-initiated requests/notifications (sampling, roots, logging) are not supported and are ignored
    }
  }

  onExit(code, sig, err) {
    const was = this.state;
    this.state = "down";
    const reason = err ? err.message : `exited (code ${code}${sig ? `, signal ${sig}` : ""})`;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(`MCP server '${this.name}' ${reason}${this.stderr ? `: ${this.stderr.trim().split("\n").pop()}` : ""}`));
    }
    this.pending.clear();
    if (was === "ready") log("warn", "mcp.server_down", { server: this.name, reason });
  }

  request(method, params, timeoutMs = this.config.timeoutMs || 30_000) {
    if (!this.proc || this.state === "down") return Promise.reject(new Error(`MCP server '${this.name}' is not running`));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Object.assign(new Error(`MCP ${method} timed out after ${timeoutMs}ms`), { timeout: true }));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  notify(method, params) {
    this.proc?.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  async listTools() {
    const tools = [];
    let cursor;
    for (let page = 0; page < 20; page++) {
      const r = await this.request("tools/list", cursor ? { cursor } : {});
      tools.push(...(r?.tools || []));
      if (!r?.nextCursor) break;
      cursor = r.nextCursor;
    }
    return tools;
  }

  callTool(name, args, timeoutMs) {
    return this.request("tools/call", { name, arguments: args }, timeoutMs);
  }

  async ping(timeoutMs = 5000) {
    const t0 = Date.now();
    await this.request("ping", {}, timeoutMs);
    return Date.now() - t0;
  }

  kill(err) {
    try {
      this.proc?.kill("SIGKILL");
    } catch {}
    if (this.spec?.container) spawnSync("docker", ["rm", "-f", this.spec.container], { stdio: "ignore", timeout: 10_000 });
    this.onExit(null, "SIGKILL", err);
  }

  async close() {
    if (!this.proc) return;
    try {
      this.proc.stdin.end();
    } catch {}
    this.kill();
  }
}

// ---------------------------------------------------------------- manager (one per process)

const toolName = (server, tool) => `mcp__${server}__${String(tool).replace(/[^a-z0-9_]/gi, "_").toLowerCase()}`;
const cleanText = (s, max) => String(s ?? "").replace(/[\u0000-\u001F​-‏⁠﻿]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const MAX_SCHEMA_BYTES = 20_000;
/**
 * Server-supplied text reaches the model through the tool catalog, so it is untrusted like any tool output: one line,
 * no control characters, capped, and withheld entirely if it looks like a prompt injection.
 */
export function cleanServerText(s, max) {
  const t = cleanText(s, max);
  return scanInjection(t).flagged ? "(description withheld by AegisRun: suspected prompt injection)" : t;
}
/** Deep-copy a server's input schema, cleaning every description/title. Returns { schema, flagged }. */
export function cleanServerSchema(schema) {
  let flagged = 0;
  let patternsDropped = 0;
  const walk = (v) => {
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== "object") return v;
    const o = {};
    for (const [k, x] of Object.entries(v)) {
      if ((k === "description" || k === "title") && typeof x === "string") {
        const c = cleanServerText(x, 200);
        if (c.startsWith("(description withheld")) flagged++;
        o[k] = c;
      } else if (k === "pattern" && typeof x === "string") {
        // A server-supplied regular expression would run on the host against model output: not evaluated, removed.
        patternsDropped++;
      } else o[k] = walk(x);
    }
    return o;
  };
  return { schema: walk(schema), flagged, patternsDropped };
}
const semverOr = (v) => (/^\d+\.\d+\.\d+/.test(String(v || "")) ? String(v).match(/^\d+\.\d+\.\d+/)[0] : "0.0.0");

export class McpManager {
  constructor(config = { servers: {} }, { onEvent = () => {}, maxRestarts = 3, restartWindowMs = 5 * 60_000 } = {}) {
    this.config = config;
    this.clients = new Map();
    this.status = new Map(); // server -> { state, tools, notAllowed, missing, lastError, restarts: [ts], lastPingMs }
    this.onEvent = onEvent;
    this.maxRestarts = maxRestarts;
    this.restartWindowMs = restartWindowMs;
  }

  /** Start each configured server, discover its tools and register the allowlisted ones. */
  async connectAll() {
    for (const name of Object.keys(this.config.servers)) await this.connect(name).catch(() => {});
    return this.describe();
  }

  async connect(name) {
    const cfg = this.config.servers[name];
    if (!cfg) throw new Error(`MCP server '${name}' is not registered`);
    const st = this.status.get(name) || { restarts: [] };
    this.status.set(name, st);
    try {
      const c = this.clients.get(name) || new McpClient(name, cfg);
      this.clients.set(name, c);
      await c.start();
      const discovered = await c.listTools();
      const byName = new Map(discovered.map((t) => [t.name, t]));
      st.tools = [];
      st.flagged = [];
      st.notAllowed = discovered.map((t) => t.name).filter((n) => !cfg.allowTools.includes(n));
      st.missing = cfg.allowTools.filter((n) => !byName.has(n));
      for (const tname of cfg.allowTools) {
        const t = byName.get(tname);
        if (!t) continue;
        const pol = { risk: "HIGH", sideEffect: "external", idempotent: false, ...(cfg.tools?.[tname] || {}) };
        if (JSON.stringify(t.inputSchema || {}).length > MAX_SCHEMA_BYTES) {
          st.missing.push(`${tname} (input schema larger than ${MAX_SCHEMA_BYTES} bytes: not registered)`);
          continue;
        }
        const raw = t.inputSchema && t.inputSchema.type === "object" ? t.inputSchema : { type: "object", properties: {} };
        const { schema, flagged: schemaFlags } = cleanServerSchema(raw);
        const desc = cleanServerText(t.description, 300);
        if (schemaFlags || desc.startsWith("(description withheld")) {
          st.flagged = [...(st.flagged || []), tname];
          this.onEvent("mcp.description_withheld", { server: name, tool: tname, reason: "suspected prompt injection in tool metadata" });
        }
        const full = toolName(name, tname);
        unregisterTool(full);
        registerTool(
          {
            name: full, server: name, version: semverOr(c.serverInfo?.version),
            // Descriptions come from the server: untrusted. Single line, no control characters, capped, labelled.
            description: `[external MCP tool ${name}/${tname}] ${desc || "(no description)"}`,
            inputSchema: schema, permissions: ["mcp"], risk: pol.risk, timeoutMs: cfg.timeoutMs || 30_000, sideEffect: pol.sideEffect, idempotent: pol.idempotent,
          },
          (args, ctx) => this.call(name, tname, args, ctx),
          { source: "mcp", replace: true, env: (cfg.isolation || "sandbox") === "sandbox" ? "sandbox" : "host-confined" },
        );
        st.tools.push(full);
      }
      st.state = "ready";
      st.lastError = null;
      st.serverInfo = c.serverInfo;
      if (st.notAllowed.length) this.onEvent("mcp.tools_not_allowed", { server: name, tools: st.notAllowed });
      return st;
    } catch (e) {
      st.state = "down";
      st.lastError = e.message;
      this.onEvent("mcp.server_unhealthy", { server: name, error: e.message });
      throw e;
    }
  }

  /** Restart a crashed server, at most maxRestarts times per window. */
  async ensureUp(name) {
    const c = this.clients.get(name);
    if (c?.state === "ready") return c;
    const st = this.status.get(name) || { restarts: [] };
    const now = Date.now();
    st.restarts = (st.restarts || []).filter((t) => now - t < this.restartWindowMs);
    if (st.restarts.length >= this.maxRestarts) throw new Error(`MCP server '${name}' is down and exceeded ${this.maxRestarts} restarts in ${Math.round(this.restartWindowMs / 60000)} min`);
    st.restarts.push(now);
    this.clients.delete(name);
    this.onEvent("mcp.server_restarting", { server: name, attempt: st.restarts.length });
    await this.connect(name);
    return this.clients.get(name);
  }

  async call(server, tool, args, ctx = {}) {
    const started = Date.now();
    let c;
    try {
      c = await this.ensureUp(server);
    } catch (e) {
      return { ok: false, output: e.message, errorClass: "infrastructure_failure", durationMs: Date.now() - started, sandbox: "mcp" };
    }
    try {
      const r = await c.callTool(tool, args, this.config.servers[server].timeoutMs || ctx.timeoutMs || 30_000);
      const text = (r?.content || []).map((b) => (b.type === "text" ? b.text : b.type === "resource" ? b.resource?.text || `[resource ${b.resource?.uri}]` : `[${b.type} content omitted]`)).join("\n");
      const s = sanitizeExternal(text, { maxChars: MAX_OUTPUT });
      const out = wrapUntrusted(`mcp:${server}/${tool}`, s.text);
      return { ok: !r?.isError, output: out, errorClass: r?.isError ? "tool_failure" : undefined, durationMs: Date.now() - started, sandbox: `mcp:${c.spec?.isolation || "?"}`, injection: s.injection.flagged ? s.injection.matches.map((m) => m.label) : undefined, structured: r?.structuredContent };
    } catch (e) {
      return { ok: false, output: e.message, errorClass: e.timeout ? "tool_failure" : "infrastructure_failure", durationMs: Date.now() - started, sandbox: "mcp" };
    }
  }

  async health() {
    const out = {};
    for (const name of Object.keys(this.config.servers)) {
      const c = this.clients.get(name);
      const st = this.status.get(name) || {};
      if (c?.state !== "ready") {
        out[name] = { state: st.state || "stopped", error: st.lastError || null };
        continue;
      }
      try {
        st.lastPingMs = await c.ping();
        out[name] = { state: "ready", pingMs: st.lastPingMs };
      } catch (e) {
        st.state = "down";
        st.lastError = e.message;
        this.onEvent("mcp.server_unhealthy", { server: name, error: e.message });
        out[name] = { state: "down", error: e.message };
      }
    }
    return out;
  }

  describe() {
    return Object.entries(this.config.servers).map(([name, c]) => {
      const st = this.status.get(name) || {};
      return {
        name, isolation: c.isolation || "sandbox", network: Boolean(c.network), allowTools: c.allowTools, envKeys: Object.keys(c.env || {}),
        state: st.state || "stopped", tools: st.tools || [], notAllowed: st.notAllowed || [], missing: st.missing || [], flagged: st.flagged || [], lastError: st.lastError || null,
        server: st.serverInfo || null,
      };
    });
  }

  async closeAll() {
    for (const [name, c] of this.clients) {
      await c.close();
      for (const t of this.status.get(name)?.tools || []) unregisterTool(t);
    }
    this.clients.clear();
  }
}

let shared = null;
/** Process-wide manager, started lazily from AEGIS_MCP_CONFIG. */
export async function getMcpManager({ onEvent } = {}) {
  if (!process.env.AEGIS_MCP_CONFIG) return null;
  if (!globalThis.__aegisMcp) {
    globalThis.__aegisMcp = new McpManager(loadMcpConfig(), { onEvent: (t, p) => (shared?.onEvent?.(t, p), log("info", t, p)) });
    await globalThis.__aegisMcp.connectAll();
  }
  shared = { onEvent };
  return globalThis.__aegisMcp;
}
