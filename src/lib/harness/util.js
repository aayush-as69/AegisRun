// Shared helpers: hashing, canonical JSON, ids, token estimation, secret redaction, structured logs.
import crypto from "node:crypto";

export const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");

export function canonical(v) {
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  if (v && typeof v === "object") {
    return (
      "{" +
      Object.keys(v)
        .sort()
        .map((k) => JSON.stringify(k) + ":" + canonical(v[k]))
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(v === undefined ? null : v);
}

export const newId = (prefix) => `${prefix}_${crypto.randomBytes(5).toString("hex")}`;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function estimateTokens(x) {
  const s = typeof x === "string" ? x : JSON.stringify(x ?? "");
  return Math.ceil(s.length / 4);
}

export function truncate(s, n) {
  s = String(s ?? "");
  return s.length > n ? s.slice(0, n) + `\n…[truncated ${s.length - n} chars]` : s;
}

const SECRET_ENV_NAMES = [
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "CRUSTDATA_API_KEY",
  "OLOSTEP_API_KEY",
  "DATABASE_URL",
  "AEGIS_LLM_API_KEY",
];

const PATTERNS = [
  /sk-[A-Za-z0-9_-]{16,}/g,
  /AIza[0-9A-Za-z_-]{20,}/g,
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /xox[abp]-[A-Za-z0-9-]{10,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /Bearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /postgres(?:ql)?:\/\/[^\s'"]+/gi,
  /((?:api[_-]?key|token|secret|passw(?:or)?d|authorization)["']?\s*[:=]\s*["']?)([^\s"',}]{6,})/gi,
];

export function redact(text) {
  if (text == null) return text;
  let s = String(text);
  for (const name of SECRET_ENV_NAMES) {
    const v = process.env[name];
    if (v && v.length >= 6) s = s.split(v).join("[REDACTED]");
  }
  for (const re of PATTERNS) {
    s = s.replace(re, (m, p1) => (p1 ? `${p1}[REDACTED]` : "[REDACTED]"));
  }
  return s;
}

export function redactDeep(v) {
  if (typeof v === "string") return redact(v);
  if (Array.isArray(v)) return v.map(redactDeep);
  if (v && typeof v === "object") {
    const out = {};
    for (const [k, val] of Object.entries(v)) out[k] = redactDeep(val);
    return out;
  }
  return v;
}

export function log(level, msg, fields = {}) {
  const line = redact(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...fields }));
  if (process.env.AEGIS_QUIET !== "1") console.log(line);
}

export function isSecretEnvName(name) {
  return /key|token|secret|pass|credential|database_url/i.test(name);
}
