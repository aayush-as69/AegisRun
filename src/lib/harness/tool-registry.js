// Versioned tool registry.
//
// Every tool (built-in, plugin or MCP) is described by a manifest:
//   name, version (semver), description, inputSchema, outputSchema?, permissions, risk, timeoutMs,
//   resources { sandbox, network }, sideEffect ("none" | "workspace" | "external"), idempotent, source.
// The manifest is what policy, dispatch and recovery rely on: permissions and risk feed decide(), timeoutMs bounds the
// call, and sideEffect + idempotent decide whether a retry after a crash needs human reconciliation.
//
// Runtime registrations (plugins, MCP) are validated here and refused if they are malformed, collide with an existing
// tool, or ask for permissions the harness does not know.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { TOOLS } from "./tools.js";

export const KNOWN_PERMISSIONS = new Set(["fs:read", "fs:write", "fs:delete", "exec:sandbox", "net:external", "mcp"]);
export const RISKS = ["LOW", "MEDIUM", "HIGH", "CRITICAL"];
export const SIDE_EFFECTS = ["none", "workspace", "external"];
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

// Side effects of the built-in tools. Workspace effects are recoverable (snapshots, re-verification); external effects
// are not. All current external tools are read-only lookups, hence idempotent.
const BUILTIN = {
  read_file: ["none", true], list_dir: ["none", true], search_code: ["none", true], find_symbol: ["none", true], git_status: ["none", true], git_diff: ["none", true],
  write_file: ["workspace", true], edit_file: ["workspace", true], delete_file: ["workspace", true], format_file: ["workspace", true],
  shell: ["workspace", false], run_python: ["workspace", false], run_tests: ["workspace", true], lint: ["none", true],
};
const meta = (globalThis.__aegisToolMeta ??= new Map());

for (const [name, t] of Object.entries(TOOLS)) {
  if (meta.has(name)) continue;
  const [sideEffect, idempotent] = BUILTIN[name] || [t.env === "network" ? "external" : "none", true];
  meta.set(name, {
    name, version: "1.0.0", source: "builtin", sideEffect, idempotent,
    resources: { sandbox: t.env === "sandbox", network: t.env === "network" },
  });
}

export function validateManifest(m) {
  const e = [];
  if (!m || typeof m !== "object") return ["manifest must be an object"];
  if (typeof m.name !== "string" || !/^[a-z][a-z0-9_]{1,63}$/.test(m.name.replace(/^mcp__[a-z0-9_-]+__/, "x"))) e.push("name must match ^[a-z][a-z0-9_]{1,63}$ (MCP tools: mcp__<server>__<tool>)");
  if (typeof m.version !== "string" || !SEMVER.test(m.version)) e.push("version must be semver (e.g. 1.0.0)");
  if (typeof m.description !== "string" || m.description.length < 5 || m.description.length > 1000) e.push("description must be 5-1000 characters");
  if (!m.inputSchema || m.inputSchema.type !== "object") e.push("inputSchema must be a JSON schema with type 'object'");
  if (m.outputSchema !== undefined && (typeof m.outputSchema !== "object" || m.outputSchema === null)) e.push("outputSchema must be an object when given");
  if (!Array.isArray(m.permissions)) e.push("permissions must be an array");
  else for (const p of m.permissions) if (!KNOWN_PERMISSIONS.has(p)) e.push(`unknown permission '${p}'`);
  if (!RISKS.includes(m.risk)) e.push(`risk must be one of ${RISKS.join(", ")}`);
  if (!Number.isInteger(m.timeoutMs) || m.timeoutMs < 100 || m.timeoutMs > 600_000) e.push("timeoutMs must be an integer between 100 and 600000");
  if (!SIDE_EFFECTS.includes(m.sideEffect)) e.push(`sideEffect must be one of ${SIDE_EFFECTS.join(", ")}`);
  if (typeof m.idempotent !== "boolean") e.push("idempotent must be true or false");
  if (m.sideEffect === "external" && !m.permissions?.includes("net:external") && !m.permissions?.includes("mcp")) e.push("a tool with external side effects must declare net:external (or be an MCP tool)");
  if (m.sideEffect === "external" && !["HIGH", "CRITICAL"].includes(m.risk) && m.idempotent === false) e.push("non-idempotent external tools must be HIGH or CRITICAL risk (they always need approval)");
  return e;
}

/**
 * Register a tool. run(args, ctx) must return { ok, output, errorClass?, ... } like built-ins.
 * Returns the stored manifest. Throws on invalid manifests or name collisions.
 */
export function registerTool(manifest, run, { source = "plugin", replace = false, env = "host-confined" } = {}) {
  const errs = validateManifest(manifest);
  if (errs.length) throw new Error(`invalid tool manifest '${manifest?.name}': ${errs.join("; ")}`);
  if (typeof run !== "function") throw new Error(`tool '${manifest.name}' has no run() function`);
  const existing = meta.get(manifest.name);
  if (existing && (existing.source === "builtin" || !replace)) throw new Error(`tool '${manifest.name}' is already registered (${existing.source} v${existing.version})`);
  TOOLS[manifest.name] = {
    name: manifest.name, description: manifest.description, inputSchema: manifest.inputSchema, outputSchema: manifest.outputSchema,
    risk: manifest.risk, permissions: manifest.permissions, timeoutMs: manifest.timeoutMs, env, run,
  };
  const m = { name: manifest.name, version: manifest.version, source, sideEffect: manifest.sideEffect, idempotent: manifest.idempotent, resources: { sandbox: env === "sandbox", network: manifest.permissions.includes("net:external") || source === "mcp" }, ...(manifest.server ? { server: manifest.server } : {}) };
  meta.set(manifest.name, m);
  return m;
}

export function unregisterTool(name) {
  const m = meta.get(name);
  if (!m || m.source === "builtin") return false;
  delete TOOLS[name];
  meta.delete(name);
  return true;
}

export function toolManifest(name) {
  const t = TOOLS[name];
  const m = meta.get(name);
  if (!t || !m) return null;
  return { name, version: m.version, source: m.source, description: t.description, inputSchema: t.inputSchema, outputSchema: t.outputSchema || null, permissions: t.permissions, risk: t.risk, timeoutMs: t.timeoutMs, resources: m.resources, sideEffect: m.sideEffect, idempotent: m.idempotent, ...(m.server ? { server: m.server } : {}) };
}

export const listToolManifests = () => Object.keys(TOOLS).map(toolManifest).filter(Boolean);

/**
 * Tools the model may see for one execution: everything except MCP tools whose server is not enabled for that execution.
 */
export function catalogFor({ enabledMcp = [] } = {}) {
  return listToolManifests()
    .filter((m) => m.source !== "mcp" || enabledMcp.includes(m.server))
    .map((m) => ({ name: m.name, description: m.description, inputSchema: m.inputSchema }));
}

/** Manifests (with source) of every tool one execution may use; context-policy.js decides what each step is shown. */
export function offerableTools({ enabledMcp = [] } = {}) {
  return listToolManifests().filter((m) => m.source !== "mcp" || enabledMcp.includes(m.server));
}

/** Validate an output against outputSchema when one is declared (best effort: JSON outputs only). */
export function checkOutput(name, output, validateArgs) {
  const t = TOOLS[name];
  if (!t?.outputSchema) return [];
  let v;
  try {
    v = typeof output === "string" ? JSON.parse(output) : output;
  } catch {
    return ["output is not JSON but the tool declares an outputSchema"];
  }
  return validateArgs(t.outputSchema, v);
}

// ---------------------------------------------------------------- plugins

/**
 * Load tool plugins: every *.mjs / *.js file in dir exporting default { manifest, run }.
 * Plugins are TRUSTED server code (installed by an operator); their outputs are still treated as untrusted data.
 * Returns { loaded: [names], errors: [{file, error}] }. A bad plugin never prevents the others from loading.
 */
const pluginCache = (globalThis.__aegisPlugins ??= new Map());
export async function loadPlugins(dir = process.env.AEGIS_PLUGIN_DIR) {
  if (dir && pluginCache.has(dir)) return pluginCache.get(dir);
  const res = { loaded: [], errors: [] };
  if (dir) pluginCache.set(dir, res);
  if (!dir || !fs.existsSync(dir)) return res;
  for (const f of fs.readdirSync(dir).filter((x) => /\.(mjs|js)$/.test(x)).sort()) {
    const file = path.join(dir, f);
    try {
      const mod = await import(pathToFileURL(file).href);
      const p = mod.default || mod;
      registerTool(p.manifest, p.run, { source: "plugin", env: p.manifest?.resources?.sandbox ? "sandbox" : "host-confined" });
      res.loaded.push(p.manifest.name);
    } catch (e) {
      res.errors.push({ file: f, error: e.message });
    }
  }
  return res;
}
