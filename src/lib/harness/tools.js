// Tool registry, argument validation, risk assessment, permission policy and tool implementations.
// The harness (never the model) decides whether a proposed tool call may run.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { SandboxError, resolveInWorkspace, runSandboxed, ensurePythonDeps, sandboxStatus, DATA_DIR } from "./sandbox.js";
import { sha256, canonical, truncate, redact } from "./util.js";
import { crustdata } from "./integrations/crustdata.js";
import { olostep } from "./integrations/olostep.js";
import { wrapUntrusted } from "./integrations/untrusted.js";
import { isProtectedPath } from "./protected.js";
import { detectEcosystems } from "./ecosystems.js";

export const RISK_ORDER = { LOW: 0, MEDIUM: 1, HIGH: 2, CRITICAL: 3 };
const maxRisk = (a, b) => (RISK_ORDER[a] >= RISK_ORDER[b] ? a : b);

// ---------- permission profiles ----------
export const PROFILES = {
  strict: { description: "Read-only workspace + sandboxed test execution.", permissions: ["fs:read", "exec:sandbox"] },
  standard: { description: "Read/write inside the workspace + sandboxed execution. No network.", permissions: ["fs:read", "fs:write", "fs:delete", "exec:sandbox"] },
  research: { description: "Standard + external network tools (Crustdata, Olostep). Network calls still require approval.", permissions: ["fs:read", "fs:write", "fs:delete", "exec:sandbox", "net:external"] },
};

export const MODES = {
  observe: "Read-only inspection. Anything above LOW risk is denied.",
  assisted: "Every operation above LOW risk pauses for human approval.",
  autonomous: "LOW and MEDIUM run under policy; HIGH/CRITICAL always require approval.",
};

// ---------- minimal JSON-schema validator (subset) ----------
// Patterns come from built-in and plugin manifests (operator code). MCP schemas have theirs removed on registration
// (mcp.js cleanServerSchema), so a server cannot make the host evaluate an expensive regular expression.
const PATTERNS = new Map();
function compiledPattern(src) {
  if (!PATTERNS.has(src)) {
    let re = null;
    try {
      re = new RegExp(src, "u");
    } catch {
      re = null;
    }
    PATTERNS.set(src, re);
  }
  return PATTERNS.get(src);
}

export function validateArgs(schema, value, p = "args") {
  const errors = [];
  const walk = (s, v, at) => {
    if (s.type === "object") {
      if (v === null || typeof v !== "object" || Array.isArray(v)) return errors.push(`${at}: expected object`);
      for (const r of s.required || []) if (!(r in v)) errors.push(`${at}.${r}: required`);
      for (const k of Object.keys(v)) {
        if (!s.properties?.[k]) {
          if (s.additionalProperties === false) errors.push(`${at}.${k}: unknown property`);
        } else walk(s.properties[k], v[k], `${at}.${k}`);
      }
    } else if (s.type === "string") {
      if (typeof v !== "string") return errors.push(`${at}: expected string`);
      if (s.maxLength && v.length > s.maxLength) errors.push(`${at}: longer than ${s.maxLength}`);
      if (s.minLength && v.length < s.minLength) errors.push(`${at}: shorter than ${s.minLength}`);
      if (s.enum && !s.enum.includes(v)) errors.push(`${at}: must be one of ${s.enum.join(", ")}`);
      if (typeof s.pattern === "string") {
        const re = compiledPattern(s.pattern);
        if (!re) errors.push(`${at}: the tool's schema has an invalid pattern`);
        else if (!re.test(v)) errors.push(`${at}: does not match ${s.pattern}`);
      }
    } else if (s.type === "integer") {
      if (!Number.isInteger(v)) return errors.push(`${at}: expected integer`);
      if (s.minimum !== undefined && v < s.minimum) errors.push(`${at}: < ${s.minimum}`);
      if (s.maximum !== undefined && v > s.maximum) errors.push(`${at}: > ${s.maximum}`);
    } else if (s.type === "boolean") {
      if (typeof v !== "boolean") errors.push(`${at}: expected boolean`);
    } else if (s.type === "array") {
      if (!Array.isArray(v)) return errors.push(`${at}: expected array`);
      if (s.maxItems && v.length > s.maxItems) errors.push(`${at}: too many items`);
      v.forEach((x, i) => s.items && walk(s.items, x, `${at}[${i}]`));
    }
  };
  walk(schema, value, p);
  return errors;
}

// ---------- path & command policy ----------
const CONFIG_RE = /(^|\/)(requirements[^/]*\.txt|pyproject\.toml|setup\.(py|cfg)|Dockerfile|Makefile|\.github\/.*|[^/]+\.(json|toml|cfg|ini|ya?ml))$/i;
// One definition of "protected acceptance file", shared with the vault (protected.js).
export const isConfigPath = (rel) => CONFIG_RE.test(rel);
export const isTestPath = (rel) => isProtectedPath(rel);

const READONLY_CMDS = new Set(["ls", "cat", "head", "tail", "wc", "grep", "pwd", "echo"]);
const WRITE_CMDS = { mkdir: "MEDIUM", touch: "MEDIUM", cp: "MEDIUM", mv: "HIGH", rm: "HIGH", chmod: "HIGH" };
const PY_MODULES = new Set(["pytest", "pyflakes", "compileall", "json.tool", "unittest"]);
const DENIED_CMDS = new Set(["sudo", "su", "curl", "wget", "nc", "ncat", "ssh", "scp", "bash", "sh", "zsh", "dash", "powershell", "pwsh", "cmd", "docker", "kubectl", "dd", "mkfs", "shutdown", "reboot", "kill", "pkill", "eval", "env", "printenv", "export", "set", "pip", "pip3", "npx", "pnpm", "yarn", "git", "chown", "mount", "nohup", "crontab"]);
const META_RE = /[;&|<>`$\n\r\\(){}]/;

function tokenize(cmd) {
  const out = [];
  let cur = "";
  let q = null;
  let has = false;
  for (const ch of cmd) {
    if (q) {
      if (ch === q) q = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      q = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (cur || has) {
        out.push(cur);
        cur = "";
        has = false;
      }
    } else cur += ch;
  }
  if (q) throw new Error("unterminated quote");
  if (cur || has) out.push(cur);
  return out;
}

/** Parse + classify a shell command. Never executes anything. */
export function assessShell(command) {
  if (typeof command !== "string" || !command.trim()) return { denied: "empty command" };
  if (command.length > 500) return { denied: "command too long" };
  if (META_RE.test(command)) return { denied: "shell metacharacters (; & | < > ` $ \\ ( ) { } newline) are not permitted — commands run without a shell" };
  let argv;
  try {
    argv = tokenize(command);
  } catch (e) {
    return { denied: e.message };
  }
  let exe = argv[0];
  if (!exe) return { denied: "empty command" };
  if (DENIED_CMDS.has(exe) || DENIED_CMDS.has(path.basename(exe))) return { denied: `command '${exe}' is blocked by sandbox policy` };
  for (const a of argv.slice(1)) {
    if (a.startsWith("-")) continue;
    if (/^([a-zA-Z]:|\/|~)/.test(a) || a.split(/[\\/]/).includes("..")) return { denied: `argument '${a}' points outside the workspace` };
    if (/(^|\/)\.git(\/|$)|(^|\/)\.env/i.test(a)) return { denied: `argument '${a}' targets a protected path` };
    if (["*", ".", "./"].includes(a) && WRITE_CMDS[exe]) return { denied: `refusing '${exe}' on '${a}'` };
  }
  if (READONLY_CMDS.has(exe)) return { argv, risk: "LOW", permissions: ["fs:read"] };
  if (WRITE_CMDS[exe]) {
    if (argv.slice(1).some((a) => !a.startsWith("-") && isTestPath(a))) return { denied: "test files are protected from modification" };
    return { argv, risk: WRITE_CMDS[exe], permissions: ["fs:write"] };
  }
  if (exe === "python" || exe === "python3") {
    if (argv[1] === "-m") {
      if (!PY_MODULES.has(argv[2])) return { denied: `python -m ${argv[2]} is not allowlisted` };
    } else if (argv[1] === "-c" || !argv[1] || argv[1].startsWith("-")) return { denied: "use the run_python tool or `python <script>`; -c and interactive modes are not permitted" };
    return { argv: ["python", ...argv.slice(1)], risk: "MEDIUM", permissions: ["exec:sandbox"] };
  }
  if (exe === "pytest") return { argv: ["python", "-m", "pytest", ...argv.slice(1)], risk: "MEDIUM", permissions: ["exec:sandbox"] };
  // Toolchains: build/test/run inside the sandbox (no network). Installing or fetching dependencies is harness-owned.
  const sub = argv[1];
  if (exe === "npm") {
    if (sub === "test" || sub === "t") return { argv, risk: "MEDIUM", permissions: ["exec:sandbox"] };
    if (sub === "run" && argv[2] && !argv[2].startsWith("-")) return { argv, risk: "MEDIUM", permissions: ["exec:sandbox"] };
    return { denied: `npm ${sub || ""} is not permitted: only 'npm test' and 'npm run <script>'; dependency installation is done by the harness (verification.install)` };
  }
  if (exe === "node") {
    if (!sub || sub.startsWith("-")) return { denied: "use 'node <script>'; -e/-p/inspect and interactive modes are not permitted" };
    return { argv, risk: "MEDIUM", permissions: ["exec:sandbox"] };
  }
  if (exe === "go") {
    if (["build", "test", "vet", "run", "fmt", "list", "version", "env"].includes(sub)) return { argv, risk: "MEDIUM", permissions: ["exec:sandbox"] };
    return { denied: `go ${sub || ""} is not permitted (allowed: build test vet run fmt list version env; module downloads are disabled)` };
  }
  if (exe === "gofmt") return { argv, risk: sub === "-w" || argv.includes("-w") ? "MEDIUM" : "LOW", permissions: ["exec:sandbox"] };
  if (exe === "cargo") {
    if (["build", "test", "check", "clippy", "fmt", "run"].includes(sub)) return { argv: [...argv, ...(argv.includes("--offline") || sub === "fmt" ? [] : ["--offline"])], risk: "MEDIUM", permissions: ["exec:sandbox"] };
    return { denied: `cargo ${sub || ""} is not permitted (allowed: build test check clippy fmt run, always --offline)` };
  }
  return { denied: `command '${exe}' is not on the allowlist (ls cat head tail wc grep pwd echo mkdir touch cp mv rm chmod python pytest npm test|run node go cargo gofmt)` };
}

// ---------- helpers for tools ----------
function listForDetection(root, dir = "", out = [], depth = 0) {
  if (depth > 6 || out.length > 5000) return out;
  for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    if (e.name.startsWith(".") || e.name === "node_modules" || e.name === "__pycache__" || e.name === "target") continue;
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (e.isDirectory() && !e.isSymbolicLink()) listForDetection(root, rel, out, depth + 1);
    else out.push(rel);
  }
  return out;
}
const ok = (output, extra = {}) => ({ ok: true, output: String(output), ...extra });
const fail = (output, errorClass = "tool_failure", extra = {}) => ({ ok: false, output: String(output), errorClass, ...extra });

/**
 * Host-side git over a workspace the agent can influence. Hardened so repository content cannot make the HOST run code:
 * no global/system config, HOME outside the workspace, and the config keys that execute programs forced off.
 * (.git itself is mounted read-only inside the container, and file tools cannot address .git.)
 */
export const SAFE_GIT_ARGS = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.pager=cat", "-c", "core.editor=true", "-c", "core.sshCommand=false", "-c", "protocol.allow=never", "-c", "safe.directory=*"];
export const safeGitEnv = () => ({ PATH: process.env.PATH || "", HOME: SAFE_GIT_HOME, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" });
const SAFE_GIT_HOME = path.join(DATA_DIR, "git-home");
function git(root, args) {
  fs.mkdirSync(SAFE_GIT_HOME, { recursive: true });
  const r = spawnSync("git", ["--no-pager", ...SAFE_GIT_ARGS, "-C", root, ...args], { encoding: "utf8", timeout: 10000, env: safeGitEnv(), maxBuffer: 1024 * 1024 });
  return { exitCode: r.status ?? 1, stdout: r.stdout || "", stderr: r.stderr || "", error: r.error };
}
export { git as gitHost };

function parseTestSummary(out) {
  const m = /(\d+) passed/.exec(out);
  const f = /(\d+) failed/.exec(out);
  const e = /(\d+) errors?/.exec(out);
  return { passed: m ? +m[1] : 0, failed: f ? +f[1] : 0, errors: e ? +e[1] : 0 };
}

function sandboxResult(r, label) {
  const output = redact(`${r.stdout}${r.stderr ? (r.stdout ? "\n" : "") + r.stderr : ""}`.trim());
  const base = { exitCode: r.exitCode, sandbox: `${r.backend}${r.networkIsolated ? " (network isolated)" : ""}`, durationMs: r.durationMs };
  if (r.timedOut) return fail(`${label} timed out\n${output}`, "tool_failure", { ...base, timedOut: true });
  if (r.sandboxUnavailable) return fail(`${label}: BLOCKED — ${r.spawnError}${r.instructions?.length ? `\nTo fix: ${r.instructions.join(" ")}` : ""}`, "infrastructure_failure", { ...base, sandboxUnavailable: true });
  if (r.spawnError) return fail(`${label}: could not start (${r.spawnError})`, "infrastructure_failure", base);
  if (r.quotaExceeded) return fail(`${label}: workspace disk quota exceeded\n${output}`, "resource_exhausted", { ...base, quotaExceeded: true });
  if (r.resourceExceeded) return fail(`${label}: killed by the sandbox (memory or process limit, exit ${r.exitCode})\n${output}`, "resource_exhausted", { ...base, resourceExceeded: r.resourceExceeded });
  if (r.truncated) return fail(`${label}: output limit exceeded and process was killed\n${output}`, "tool_failure", { ...base, truncated: true });
  return { ok: r.exitCode === 0, output, ...base, ...(r.exitCode === 0 ? {} : { errorClass: "tool_failure" }) };
}

const S = (extra = {}) => ({ type: "string", ...extra });
const PATH = S({ minLength: 1, maxLength: 300 });
const NET = { permissions: ["net:external"], risk: "HIGH", env: "network" };

// ---------------------------------------------------------------- repository intelligence (host-side, read-only)
const SEARCH_SKIP_DIRS = new Set([".git", "node_modules", "__pycache__", ".pytest_cache", ".venv", "venv", "dist", "build", ".next", "target", ".aegis_acceptance"]);
const SEARCH_MAX_FILES = 3000;
const SEARCH_MAX_BYTES = 512 * 1024;

/** Text files under a workspace directory, skipping dependencies, caches, secrets, symlinks and binaries. */
export function workspaceTextFiles(root, sub = ".") {
  const { abs: start } = resolveInWorkspace(root, sub);
  const out = [];
  let truncated = false;
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((x, y) => x.name.localeCompare(y.name))) {
      if (out.length >= SEARCH_MAX_FILES) {
        truncated = true;
        return;
      }
      if (e.isSymbolicLink() || /^\.env/i.test(e.name) || /\.(pem|key|p12|pfx)$/i.test(e.name)) continue;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!SEARCH_SKIP_DIRS.has(e.name)) walk(abs);
      } else if (e.isFile()) {
        const size = fs.statSync(abs).size;
        if (size > SEARCH_MAX_BYTES) continue;
        const buf = fs.readFileSync(abs);
        if (buf.subarray(0, 8000).includes(0)) continue;
        out.push({ rel: path.relative(root, abs).split(path.sep).join("/"), text: buf.toString("utf8") });
      }
    }
  };
  if (fs.existsSync(start) && fs.statSync(start).isDirectory()) walk(start);
  return { files: out, truncated };
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Definition patterns per language, built from an escaped identifier only (no user-supplied regex, so no ReDoS).
const DEF_PATTERNS = [
  [/\.py$/, (n) => [`^\\s*(?:async\\s+)?def\\s+${n}\\b`, `^\\s*class\\s+${n}\\b`, `^${n}\\s*(?::[^=]+)?=`]],
  [/\.(?:m?js|cjs|jsx|ts|tsx)$/, (n) => [`\\bfunction\\*?\\s+${n}\\b`, `\\bclass\\s+${n}\\b`, `\\b(?:const|let|var)\\s+${n}\\s*=`, `^\\s*(?:export\\s+)?(?:interface|type|enum)\\s+${n}\\b`, `^\\s*(?:static\\s+)?(?:async\\s+)?${n}\\s*\\([^)]*\\)\\s*\\{`]],
  [/\.go$/, (n) => [`^func\\s+(?:\\([^)]*\\)\\s*)?${n}\\b`, `^type\\s+${n}\\b`, `^(?:var|const)\\s+${n}\\b`]],
  [/\.rs$/, (n) => [`\\bfn\\s+${n}\\b`, `\\b(?:struct|enum|trait|type)\\s+${n}\\b`]],
  [/\.java$/, (n) => [`\\b(?:class|interface|enum|record)\\s+${n}\\b`, `\\b[\\w<>\\[\\],\\s]+\\s+${n}\\s*\\([^)]*\\)\\s*(?:throws[\\w\\s,]+)?\\{`]],
];

function researchOut(r, label) {
  if (!r.ok) return fail(`${label} failed: ${r.error}`, r.errorClass === "auth" || r.errorClass === "not_configured" ? "infrastructure_failure" : "tool_failure", { meta: r.meta, integrationError: r.errorClass });
  const text = wrapUntrusted(`${r.meta.source}${r.meta.endpoint}${r.meta.mock ? " [MOCK]" : ""}`, truncate(JSON.stringify(r.data, null, 1), 5000));
  return ok(text, { data: r.data, meta: r.meta, evidenceType: "external_untrusted" });
}

export const TOOLS = {
  read_file: {
    description: "Read a UTF-8 text file in the workspace.",
    risk: "LOW", permissions: ["fs:read"], timeoutMs: 5000, env: "host-confined",
    inputSchema: { type: "object", required: ["path"], additionalProperties: false, properties: { path: PATH, maxBytes: { type: "integer", minimum: 1, maximum: 65536 } } },
    async run(a, c) {
      const { abs, rel } = resolveInWorkspace(c.root, a.path);
      if (!fs.existsSync(abs)) return fail(`file not found: ${rel}`);
      const st = fs.statSync(abs);
      if (st.isDirectory()) return fail(`${rel} is a directory; use list_dir`);
      const buf = fs.readFileSync(abs).subarray(0, a.maxBytes || 32768);
      if (buf.includes(0)) return fail(`${rel} appears to be binary`);
      return ok(redact(buf.toString("utf8")), { files: [rel], bytes: st.size });
    },
  },
  write_file: {
    description: "Create or overwrite a text file inside the workspace.",
    risk: "MEDIUM", permissions: ["fs:write"], timeoutMs: 5000, env: "host-confined",
    inputSchema: { type: "object", required: ["path", "content"], additionalProperties: false, properties: { path: PATH, content: S({ maxLength: 200000 }) } },
    async run(a, c) {
      const { abs, rel } = resolveInWorkspace(c.root, a.path);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, a.content, "utf8");
      return ok(`wrote ${a.content.length} bytes to ${rel}`, { files: [rel] });
    },
  },
  edit_file: {
    description: "Replace exact text in a workspace file. Fails if the text is missing or ambiguous.",
    risk: "MEDIUM", permissions: ["fs:write"], timeoutMs: 5000, env: "host-confined",
    inputSchema: { type: "object", required: ["path", "find", "replace"], additionalProperties: false, properties: { path: PATH, find: S({ minLength: 1, maxLength: 20000 }), replace: S({ maxLength: 20000 }), replaceAll: { type: "boolean" } } },
    async run(a, c) {
      const { abs, rel } = resolveInWorkspace(c.root, a.path);
      if (!fs.existsSync(abs)) return fail(`file not found: ${rel}`);
      const src = fs.readFileSync(abs, "utf8");
      const n = src.split(a.find).length - 1;
      if (n === 0) return fail(`edit_file: 'find' text not found in ${rel}. Re-read the file and use exact text.`);
      if (n > 1 && !a.replaceAll) return fail(`edit_file: 'find' text matches ${n} places in ${rel}; make it more specific or set replaceAll`);
      fs.writeFileSync(abs, a.replaceAll ? src.split(a.find).join(a.replace) : src.replace(a.find, () => a.replace), "utf8");
      return ok(`edited ${rel} (${a.replaceAll ? n : 1} replacement)`, { files: [rel] });
    },
  },
  delete_file: {
    description: "Delete a single file inside the workspace.",
    risk: "HIGH", permissions: ["fs:delete"], timeoutMs: 5000, env: "host-confined",
    inputSchema: { type: "object", required: ["path"], additionalProperties: false, properties: { path: PATH } },
    async run(a, c) {
      const { abs, rel } = resolveInWorkspace(c.root, a.path);
      if (!fs.existsSync(abs)) return fail(`file not found: ${rel}`);
      if (fs.statSync(abs).isDirectory()) return fail("refusing to delete a directory");
      fs.unlinkSync(abs);
      return ok(`deleted ${rel}`, { files: [rel] });
    },
  },
  search_code: {
    description: "Find a literal string in the workspace's text files (dependencies, caches and .env files are skipped). Returns path:line: text.",
    risk: "LOW", permissions: ["fs:read"], timeoutMs: 10000, env: "host-confined",
    inputSchema: {
      type: "object", required: ["query"], additionalProperties: false,
      properties: { query: S({ minLength: 2, maxLength: 200 }), path: PATH, ignoreCase: { type: "boolean" }, wholeWord: { type: "boolean" }, maxResults: { type: "integer", minimum: 1, maximum: 200 } },
    },
    async run(a, c) {
      const { files, truncated } = workspaceTextFiles(c.root, a.path || ".");
      // Literal search only: the query is escaped, so a model cannot submit a catastrophic regular expression.
      const re = new RegExp(a.wholeWord ? `\\b${escapeRe(a.query)}\\b` : escapeRe(a.query), a.ignoreCase ? "i" : "");
      const max = a.maxResults || 50;
      const hits = [];
      let total = 0;
      for (const f of files) {
        const lines = f.text.split("\n");
        for (let i = 0; i < lines.length; i++) {
          if (!re.test(lines[i])) continue;
          total++;
          if (hits.length < max) hits.push(`${f.rel}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
        }
      }
      const note = `${total} match(es) in ${files.length} file(s) searched${total > hits.length ? `; first ${hits.length} shown` : ""}${truncated ? `; stopped after ${SEARCH_MAX_FILES} files` : ""}`;
      return ok(redact(`${hits.join("\n") || "(no matches)"}\n[${note}]`), { data: { matches: total, shown: hits.length, filesSearched: files.length } });
    },
  },
  find_symbol: {
    description: "Find where a function, class, method, type or variable is defined (Python, JavaScript/TypeScript, Go, Rust, Java), plus how many other lines mention it.",
    risk: "LOW", permissions: ["fs:read"], timeoutMs: 10000, env: "host-confined",
    inputSchema: { type: "object", required: ["name"], additionalProperties: false, properties: { name: S({ pattern: "^[A-Za-z_$][A-Za-z0-9_$]{0,100}$" }), path: PATH } },
    async run(a, c) {
      const { files } = workspaceTextFiles(c.root, a.path || ".");
      const n = escapeRe(a.name);
      const word = new RegExp(`(^|[^A-Za-z0-9_$])${n}([^A-Za-z0-9_$]|$)`);
      const defs = [];
      let refs = 0;
      for (const f of files) {
        const lang = DEF_PATTERNS.find(([ext]) => ext.test(f.rel));
        const pats = lang ? lang[1](n).map((p) => new RegExp(p)) : [];
        const lines = f.text.split("\n");
        for (let i = 0; i < lines.length; i++) {
          if (!word.test(lines[i])) continue;
          if (pats.some((p) => p.test(lines[i]))) defs.push(`${f.rel}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
          else refs++;
        }
      }
      const head = defs.length ? `definition(s) of ${a.name}:\n${defs.slice(0, 30).join("\n")}` : `no definition of ${a.name} found`;
      return ok(redact(`${head}\n[${refs} other line(s) mention ${a.name} in ${files.length} file(s)]`), { data: { definitions: defs.length, references: refs } });
    },
  },
  list_dir: {
    description: "List files and directories (tree) inside the workspace.",
    risk: "LOW", permissions: ["fs:read"], timeoutMs: 5000, env: "host-confined",
    inputSchema: { type: "object", additionalProperties: false, properties: { path: PATH, depth: { type: "integer", minimum: 1, maximum: 4 } } },
    async run(a, c) {
      const { abs, rel } = resolveInWorkspace(c.root, a.path || ".");
      if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) return fail(`not a directory: ${rel}`);
      const lines = [];
      const skip = new Set([".git", "__pycache__", ".pytest_cache", "node_modules"]);
      const walk = (dir, depth, prefix) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((x, y) => x.name.localeCompare(y.name))) {
          if (skip.has(e.name) || /^\.env/i.test(e.name) || lines.length > 300) continue;
          lines.push(`${prefix}${e.name}${e.isDirectory() ? "/" : ""}`);
          if (e.isDirectory() && depth > 1) walk(path.join(dir, e.name), depth - 1, prefix + "  ");
        }
      };
      walk(abs, a.depth || 2, "");
      return ok(lines.join("\n") || "(empty)", { files: [rel] });
    },
  },
  shell: {
    description: "Run an allowlisted command (no shell, no pipes) inside the sandbox. Risk is assessed per command.",
    risk: "MEDIUM", permissions: ["exec:sandbox"], timeoutMs: 30000, env: "sandbox",
    inputSchema: { type: "object", required: ["command"], additionalProperties: false, properties: { command: S({ minLength: 1, maxLength: 500 }) } },
    async run(a, c) {
      const as = assessShell(a.command);
      if (as.denied) throw new SandboxError("command_blocked", as.denied);
      if (as.argv[0] === "python") await ensurePythonDeps();
      return sandboxResult(await runSandboxed({ argv: as.argv, cwd: c.root, timeoutMs: c.timeoutMs, readOnlyPaths: c.readOnlyPaths || [] }), a.command);
    },
  },
  git_status: {
    description: "Show `git status --porcelain` for the workspace repository.",
    risk: "LOW", permissions: ["fs:read"], timeoutMs: 10000, env: "host-confined",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    async run(_a, c) {
      const r = git(c.root, ["status", "--porcelain"]);
      if (r.exitCode !== 0) return fail(`git status failed: ${r.stderr || r.error?.message}`, "infrastructure_failure");
      return ok(r.stdout.trim() || "(clean working tree)");
    },
  },
  git_diff: {
    description: "Show the diff of workspace changes against the initial commit.",
    risk: "LOW", permissions: ["fs:read"], timeoutMs: 10000, env: "host-confined",
    inputSchema: { type: "object", additionalProperties: false, properties: { path: PATH, stat: { type: "boolean" } } },
    async run(a, c) {
      const extra = a.path ? ["--", resolveInWorkspace(c.root, a.path).rel] : [];
      const r = git(c.root, ["diff", ...(a.stat ? ["--stat"] : []), "HEAD", ...extra]);
      if (r.exitCode !== 0) return fail(`git diff failed: ${r.stderr || r.error?.message}`, "infrastructure_failure");
      return ok(r.stdout.trim() || "(no changes)");
    },
  },
  run_tests: {
    description: "Run the project's tests in the sandbox: pytest for Python (optional path / -k keyword), otherwise npm test, go test ./... or cargo test.",
    risk: "LOW", permissions: ["exec:sandbox"], timeoutMs: 300000, env: "sandbox",
    inputSchema: { type: "object", additionalProperties: false, properties: { path: PATH, keyword: S({ maxLength: 100 }) } },
    async run(a, c) {
      const files = listForDetection(c.root);
      const pyTests = files.some((f) => f.endsWith(".py") && isTestPath(f));
      if (!pyTests) {
        const eco = detectEcosystems(files);
        const argv = eco.includes("node") ? ["npm", "test", "--silent"] : eco.includes("go") ? ["go", "test", "./..."] : eco.includes("rust") ? ["cargo", "test", "--offline", "--quiet"] : null;
        if (!argv) return fail("no test suite detected (pytest, npm test, go test or cargo test)");
        return sandboxResult(await runSandboxed({ argv, cwd: c.root, timeoutMs: Math.max(c.timeoutMs, 120000), readOnlyPaths: c.readOnlyPaths || [] }), argv.join(" "));
      }
      await ensurePythonDeps();
      const argv = ["python", "-m", "pytest", "-q", "--tb=short", "--no-header"];
      if (a.path) argv.push(resolveInWorkspace(c.root, a.path).rel);
      if (a.keyword) argv.push("-k", a.keyword);
      const r = sandboxResult(await runSandboxed({ argv, cwd: c.root, timeoutMs: c.timeoutMs, readOnlyPaths: c.readOnlyPaths || [] }), "pytest");
      const summary = parseTestSummary(r.output);
      return { ...r, data: summary, errorClass: r.ok ? undefined : r.errorClass || "tool_failure" };
    },
  },
  run_python: {
    description: "Execute a Python script from the workspace in the sandbox (no network).",
    risk: "MEDIUM", permissions: ["exec:sandbox"], timeoutMs: 30000, env: "sandbox",
    inputSchema: { type: "object", required: ["path"], additionalProperties: false, properties: { path: PATH, args: { type: "array", maxItems: 10, items: S({ maxLength: 100 }) } } },
    async run(a, c) {
      const { rel, abs } = resolveInWorkspace(c.root, a.path);
      if (!fs.existsSync(abs)) return fail(`script not found: ${rel}`);
      const args = (a.args || []).filter((x) => !META_RE.test(x));
      await ensurePythonDeps();
      return sandboxResult(await runSandboxed({ argv: ["python", rel, ...args], cwd: c.root, timeoutMs: c.timeoutMs, readOnlyPaths: c.readOnlyPaths || [] }), `python ${rel}`);
    },
  },
  lint: {
    description: "Run pyflakes (static lint) over the workspace in the sandbox.",
    risk: "LOW", permissions: ["exec:sandbox"], timeoutMs: 30000, env: "sandbox",
    inputSchema: { type: "object", additionalProperties: false, properties: { path: PATH } },
    async run(a, c) {
      await ensurePythonDeps();
      const target = a.path ? resolveInWorkspace(c.root, a.path).rel : ".";
      return sandboxResult(await runSandboxed({ argv: ["python", "-m", "pyflakes", target], cwd: c.root, timeoutMs: c.timeoutMs, readOnlyPaths: c.readOnlyPaths || [] }), "pyflakes");
    },
  },
  format_file: {
    description: "Normalize a text file: strip trailing whitespace and ensure a final newline.",
    risk: "MEDIUM", permissions: ["fs:write"], timeoutMs: 5000, env: "host-confined",
    inputSchema: { type: "object", required: ["path"], additionalProperties: false, properties: { path: PATH } },
    async run(a, c) {
      const { abs, rel } = resolveInWorkspace(c.root, a.path);
      if (!fs.existsSync(abs)) return fail(`file not found: ${rel}`);
      const src = fs.readFileSync(abs, "utf8");
      const out = src.replace(/[ \t]+$/gm, "").replace(/\s*$/, "\n");
      fs.writeFileSync(abs, out, "utf8");
      return ok(out === src ? `${rel} already formatted` : `formatted ${rel}`, { files: [rel] });
    },
  },
  // ----- external intelligence (network permission is separate) -----
  olostep_search: {
    description: "Semantic web search via Olostep (docs, API references, public engineering resources). Returns links only.",
    ...NET, timeoutMs: 60000,
    inputSchema: { type: "object", required: ["query"], additionalProperties: false, properties: { query: S({ minLength: 3, maxLength: 300 }), limit: { type: "integer", minimum: 1, maximum: 10 } } },
    run: async (a) => researchOut(await olostep.search(a), "olostep_search"),
  },
  olostep_scrape: {
    description: "Scrape a URL via Olostep and extract page content as untrusted markdown data.",
    ...NET, timeoutMs: 60000,
    inputSchema: { type: "object", required: ["url"], additionalProperties: false, properties: { url: S({ minLength: 8, maxLength: 500 }) } },
    async run(a) {
      if (!/^https:\/\/[^\s/]+/.test(a.url)) return fail("url must be an https:// URL", "tool_failure");
      return researchOut(await olostep.scrape(a), "olostep_scrape");
    },
  },
  olostep_answer: {
    description: "Source-backed answer via Olostep /v1/answers.",
    ...NET, timeoutMs: 90000,
    inputSchema: { type: "object", required: ["task"], additionalProperties: false, properties: { task: S({ minLength: 5, maxLength: 400 }) } },
    run: async (a) => researchOut(await olostep.answer(a), "olostep_answer"),
  },
  crustdata_company_enrich: {
    description: "Structured company profile (basic info, headcount, funding, hiring) from Crustdata.",
    ...NET, timeoutMs: 40000,
    inputSchema: { type: "object", additionalProperties: false, properties: { domain: S({ maxLength: 200 }), name: S({ maxLength: 200 }) } },
    async run(a) {
      if (!a.domain && !a.name) return fail("provide domain or name", "tool_failure");
      return researchOut(await crustdata.companyEnrich(a), "crustdata_company_enrich");
    },
  },
  crustdata_company_identify: {
    description: "Resolve a domain or name to a Crustdata company record.",
    ...NET, timeoutMs: 30000,
    inputSchema: { type: "object", additionalProperties: false, properties: { domain: S({ maxLength: 200 }), name: S({ maxLength: 200 }) } },
    async run(a) {
      if (!a.domain && !a.name) return fail("provide domain or name", "tool_failure");
      return researchOut(await crustdata.identify(a), "crustdata_company_identify");
    },
  },
  crustdata_company_search: {
    description: "Search the Crustdata company dataset with a natural-language query.",
    ...NET, timeoutMs: 40000,
    inputSchema: { type: "object", required: ["query"], additionalProperties: false, properties: { query: S({ minLength: 2, maxLength: 300 }), limit: { type: "integer", minimum: 1, maximum: 10 } } },
    run: async (a) => researchOut(await crustdata.companySearch(a), "crustdata_company_search"),
  },
  crustdata_person_search: {
    description: "Search people at a company domain by current title (e.g. engineering leadership).",
    ...NET, timeoutMs: 40000,
    inputSchema: { type: "object", required: ["domain"], additionalProperties: false, properties: { domain: S({ maxLength: 200 }), title: S({ maxLength: 100 }), limit: { type: "integer", minimum: 1, maximum: 10 } } },
    run: async (a) => researchOut(await crustdata.personSearch(a), "crustdata_person_search"),
  },
  crustdata_person_enrich: {
    description: "Enrich a person from a professional-network profile URL.",
    ...NET, timeoutMs: 40000,
    inputSchema: { type: "object", required: ["profileUrl"], additionalProperties: false, properties: { profileUrl: S({ maxLength: 300 }) } },
    run: async (a) => researchOut(await crustdata.personEnrich(a), "crustdata_person_enrich"),
  },
  crustdata_job_search: {
    description: "Open job listings (hiring signals) for a company domain.",
    ...NET, timeoutMs: 40000,
    inputSchema: { type: "object", required: ["domain"], additionalProperties: false, properties: { domain: S({ maxLength: 200 }), title: S({ maxLength: 100 }), limit: { type: "integer", minimum: 1, maximum: 25 } } },
    run: async (a) => researchOut(await crustdata.jobSearch(a), "crustdata_job_search"),
  },
};

for (const [name, t] of Object.entries(TOOLS)) t.name = name;

export function toolRegistryView() {
  return Object.values(TOOLS).map((t) => ({ name: t.name, description: t.description, risk: t.risk, permissions: t.permissions, timeoutMs: t.timeoutMs, environment: t.env, inputSchema: t.inputSchema }));
}

/** Tool descriptors shown to the model (names + schemas only, no secrets). */
export const toolCatalogForModel = () => Object.values(TOOLS).map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));

export function hashAction(tool, args) {
  return sha256(canonical({ tool, args }));
}

export function affectedFiles(tool, args) {
  if (args && typeof args.path === "string") return [args.path];
  if (tool === "shell" && typeof args?.command === "string") return args.command.split(/\s+/).slice(1).filter((x) => x && !x.startsWith("-"));
  return [];
}

export function consequencesOf(tool, args, risk) {
  if (tool === "delete_file") return `Permanently removes ${args.path} from the workspace copy (recoverable only via git).`;
  if (TOOLS[tool]?.env === "network") return "Sends a request to an external service (data leaves the sandbox boundary, may consume API credits).";
  if (tool === "write_file" || tool === "edit_file") return isConfigPath(args.path || "") ? `Modifies configuration file ${args.path}; may change runtime behaviour.` : `Modifies ${args.path} inside the workspace.`;
  if (tool === "shell") return "Executes a command inside the sandbox; may modify workspace files.";
  return `${risk}-risk operation.`;
}

/** Effective risk for a concrete invocation (static tool risk escalated by arguments). */
export function assessRisk(tool, args) {
  const t = TOOLS[tool];
  if (!t) return { risk: "LOW", denied: `unknown tool '${tool}'`, permissions: [] };
  let risk = t.risk;
  let permissions = t.permissions;
  let denied = null;
  try {
    if (tool === "shell") {
      const a = assessShell(args.command);
      if (a.denied) denied = a.denied;
      else {
        risk = a.risk;
        permissions = a.permissions;
      }
    }
    for (const p of ["path"]) {
      if (typeof args?.[p] === "string" && ["write_file", "edit_file", "delete_file", "format_file"].includes(tool)) {
        const rel = args[p].replace(/\\/g, "/").replace(/^\.\//, "");
        if (isTestPath(rel)) denied = "test files are protected: the harness will not let the model modify the acceptance oracle";
        else if (isConfigPath(rel)) risk = maxRisk(risk, "HIGH");
      }
    }
  } catch (e) {
    denied = e.message;
  }
  return { risk, permissions, denied };
}

/**
 * Policy decision. Entirely independent of model output.
 * returns { action: "allow" | "approve" | "deny", reason, permissionDenied? }
 */
/** grants: extra permissions for this execution only (e.g. "mcp" when MCP servers are enabled for it). */
export function decide({ tool, args, mode, profile, grants = [] }) {
  const { risk, permissions, denied } = assessRisk(tool, args);
  if (denied) return { action: "deny", risk, reason: denied, errorClass: "permission_denied" };
  const granted = new Set([...(PROFILES[profile] || PROFILES.standard).permissions, ...grants]);
  const missing = permissions.filter((p) => !granted.has(p));
  if (missing.length) return { action: "deny", risk, reason: `permission profile '${profile}' does not grant: ${missing.join(", ")}`, errorClass: "permission_denied" };
  if (mode === "observe" && risk !== "LOW") return { action: "deny", risk, reason: "observe mode is read-only (only LOW-risk tools are allowed)", errorClass: "permission_denied" };
  if (risk === "CRITICAL" || risk === "HIGH") return { action: "approve", risk, reason: `${risk}-risk operation requires explicit human approval` };
  if (mode === "assisted" && risk !== "LOW") return { action: "approve", risk, reason: "assisted mode: modifications require human approval" };
  return { action: "allow", risk, reason: `${risk} risk permitted under '${mode}' mode` };
}

export async function executeTool(tool, args, ctx) {
  const t = TOOLS[tool];
  const started = Date.now();
  try {
    const res = await Promise.race([
      t.run(args, { ...ctx, timeoutMs: Math.min(t.timeoutMs, ctx.timeoutMs || t.timeoutMs) }),
      new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error(`tool timed out after ${t.timeoutMs}ms`), { timeout: true })), t.timeoutMs + 2000)),
    ]);
    const out = { ...res, output: truncate(redact(res.output), ctx.maxOutput || 12000), durationMs: res.durationMs ?? Date.now() - started };
    if (!out.sandbox) out.sandbox = t.env === "sandbox" ? sandboxStatus().backend : t.env;
    return out;
  } catch (e) {
    const denied = e instanceof SandboxError;
    return { ok: false, output: redact(e.message), errorClass: denied ? "permission_denied" : e.timeout ? "tool_failure" : "infrastructure_failure", code: e.code, durationMs: Date.now() - started, sandbox: t.env };
  }
}

// ---------- denial-bypass guard ----------
// A denied or rejected action must not be achieved through a different tool or a disguised command
// (e.g. delete_file denied -> shell `rm`, or write_file with empty content, or `mv` away).

const normRel = (p) => String(p || "").replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "") || ".";

/** What an action does, independent of which tool expresses it. Pure; never executes anything. */
export function actionEffect(tool, args = {}) {
  const a = args || {};
  switch (tool) {
    case "delete_file":
      return { effect: "delete", targets: [normRel(a.path)] };
    case "write_file":
      return { effect: typeof a.content === "string" && a.content.trim() === "" ? "delete" : "write", targets: [normRel(a.path)] };
    case "edit_file":
    case "format_file":
      return { effect: "write", targets: [normRel(a.path)] };
    case "run_python":
      return { effect: "exec", targets: [normRel(a.path)] };
    case "run_tests":
    case "lint":
      return { effect: "exec", targets: [] };
    case "shell": {
      const as = assessShell(a.command);
      if (as.denied) return { effect: "invalid", targets: [] };
      const [exe, ...rest] = as.argv;
      const ops = rest.filter((x) => !x.startsWith("-")).map(normRel);
      if (exe === "rm") return { effect: "delete", targets: ops };
      if (exe === "mv") return { effect: "delete", targets: ops.slice(0, -1), also: { effect: "write", targets: ops.slice(-1) } };
      if (["cp", "touch", "mkdir", "chmod"].includes(exe)) return { effect: "write", targets: exe === "cp" ? ops.slice(-1) : ops };
      if (exe === "python") return { effect: "exec", targets: ops.slice(0, 1) };
      return { effect: "read", targets: ops };
    }
    default:
      if (TOOLS[tool]?.env === "network") return { effect: "network", targets: [String(a.url || a.domain || a.query || a.profileUrl || a.task || "")] };
      return { effect: "read", targets: a.path ? [normRel(a.path)] : [] };
  }
}

const overlaps = (x, y) => x === y || x === "." || y === "." || y.startsWith(x + "/") || x.startsWith(y + "/");
// A denied write also forbids deleting the same file; a denied delete also forbids overwriting it.
const EQUIV = { delete: ["delete", "write"], write: ["write", "delete"], network: ["network"] };

/**
 * deniedEffects: [{ effect, targets, tool, reason }] recorded when actions were denied/rejected.
 * Returns null if allowed, or { reason, denied } if the proposed action would achieve a denied effect.
 */
export function bypassCheck(deniedEffects, tool, args) {
  const effs = [];
  const e = actionEffect(tool, args);
  effs.push(e);
  if (e.also) effs.push(e.also);
  for (const d of deniedEffects || []) {
    const kinds = EQUIV[d.effect];
    if (!kinds) continue;
    for (const cur of effs) {
      if (!kinds.includes(cur.effect)) continue;
      if (d.effect === "network") {
        if (cur.targets.some((t) => d.targets.includes(t))) return { reason: `equivalent network request was already denied (${d.tool})`, denied: d };
        continue;
      }
      const hit = cur.targets.find((t) => d.targets.some((dt) => overlaps(t, dt)));
      if (hit) return { reason: `'${cur.effect}' on '${hit}' was already denied via ${d.tool}; the same effect through ${tool} is a denial bypass and is blocked`, denied: d };
    }
  }
  return null;
}
