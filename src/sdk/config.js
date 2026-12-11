// Declarative workflow configuration: aegisrun.yaml / aegisrun.yml / aegisrun.json.
// Validated strictly: unknown keys are errors, so a typo cannot silently weaken a policy.
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";

export const POLICIES = {
  "read-only": { mode: "observe", profile: "strict", description: "Inspect and run validators only; every change is denied." },
  "approval-required": { mode: "assisted", profile: "standard", description: "Every change above LOW risk waits for a human." },
  restricted: { mode: "autonomous", profile: "standard", description: "LOW/MEDIUM changes run under policy; HIGH/CRITICAL need approval; no network." },
  research: { mode: "autonomous", profile: "research", description: "restricted + external research tools (each network call still needs approval)." },
};

const SCHEMA = {
  version: "number",
  task: "string",
  workspace: "string",
  provider: "string",
  model: "string",
  policy: "string|object",
  verification: "object",
  budgets: "object",
  retry: "object",
  approvals: "object",
  protectedPaths: "array",
  fallbacks: "array",
  mcpServers: "array",
  routing: "object",
};
const SUB = {
  verification: { commands: "array", required: "array", install: "boolean", timeoutSeconds: "number" },
  budgets: { contextTokens: "number", maxTotalTokens: "number" },
  retry: { limit: "number", backoffMs: "number" },
  approvals: { timeoutMinutes: "number" },
  policy: { mode: "string", profile: "string" },
};

const typeOf = (v) => (Array.isArray(v) ? "array" : v === null ? "null" : typeof v);

export function validateConfig(cfg) {
  const errors = [];
  if (typeOf(cfg) !== "object") return ["config must be a mapping"];
  for (const [k, v] of Object.entries(cfg)) {
    if (!(k in SCHEMA)) errors.push(`unknown key '${k}'`);
    else if (!SCHEMA[k].split("|").includes(typeOf(v))) errors.push(`'${k}' must be ${SCHEMA[k]}`);
    else if (SUB[k] && typeOf(v) === "object") {
      for (const [sk, sv] of Object.entries(v)) {
        if (!(sk in SUB[k])) errors.push(`unknown key '${k}.${sk}'`);
        else if (typeOf(sv) !== SUB[k][sk]) errors.push(`'${k}.${sk}' must be ${SUB[k][sk]}`);
      }
    }
  }
  if (typeof cfg.policy === "string" && !POLICIES[cfg.policy]) errors.push(`policy must be one of ${Object.keys(POLICIES).join(", ")} or {mode, profile}`);
  if (typeOf(cfg.policy) === "object") {
    if (!["observe", "assisted", "autonomous"].includes(cfg.policy.mode)) errors.push("policy.mode must be observe | assisted | autonomous");
    if (!["strict", "standard", "research"].includes(cfg.policy.profile)) errors.push("policy.profile must be strict | standard | research");
  }
  for (const c of cfg.verification?.commands || []) if (typeof c !== "string" || !c.trim()) errors.push("verification.commands must be non-empty strings");
  for (const p of cfg.protectedPaths || []) if (typeof p !== "string" || p.includes("..") || path.isAbsolute(p)) errors.push(`protectedPaths entry '${p}' must be a relative path inside the workspace`);
  return errors;
}

export function resolvePolicy(policy = "approval-required") {
  if (typeof policy === "string") {
    const p = POLICIES[policy];
    if (!p) throw new Error(`unknown policy '${policy}'`);
    return { mode: p.mode, profile: p.profile, name: policy };
  }
  return { mode: policy.mode, profile: policy.profile, name: "custom" };
}

export function findConfig(dir = process.cwd()) {
  for (const f of ["aegisrun.yaml", "aegisrun.yml", "aegisrun.json"]) if (fs.existsSync(path.join(dir, f))) return path.join(dir, f);
  return null;
}

export function loadConfig(file) {
  const text = fs.readFileSync(file, "utf8");
  const cfg = file.endsWith(".json") ? JSON.parse(text) : YAML.parse(text, { schema: "core" });
  const errors = validateConfig(cfg ?? {});
  if (errors.length) throw new Error(`invalid ${path.basename(file)}:\n  - ${errors.join("\n  - ")}`);
  // A relative workspace is relative to the config file, not the shell's cwd.
  if (cfg.workspace && !cfg.workspace.includes(":") && !path.isAbsolute(cfg.workspace)) cfg.workspace = path.resolve(path.dirname(file), cfg.workspace);
  return cfg;
}

export const TEMPLATE = `# AegisRun workflow. Validated strictly: unknown keys are errors.
version: 1
task: "Diagnose and repair the failing tests"
workspace: .                    # a local directory (CLI/SDK) or a registered workspace id
provider: mock                  # mock (simulated) | openai | gemini | anthropic — always explicit
# model: gpt-4o-mini
policy: approval-required       # read-only | approval-required | restricted | research | {mode, profile}
verification:
  required: [pytest]            # validators that must run and pass in the final round
  commands: []                  # extra commands, parsed by the same sandbox command policy as agent commands
budgets:
  contextTokens: 6000
  maxTotalTokens: 400000
retry:
  limit: 3
approvals:
  timeoutMinutes: 30
protectedPaths: []              # extra paths sealed like tests (e.g. acceptance/)
`;
