// Authentication, role-based authorization, workspace scoping and rate limiting for the control plane.
//
// Principals are API tokens. A token is shown once at creation; only sha256(token) is stored.
// Roles (cumulative where noted):
//   viewer    read everything in its workspaces
//   operator  viewer + create executions, pause/resume/cancel its OWN executions, run benchmarks, write memory
//   approver  viewer + decide approvals (by default not on executions it created: separation of duties)
//   admin     everything, incl. token management, integration probes, controlling any execution
//
// The policy is a pure function (can()) so it is unit-tested without a database.
import crypto from "node:crypto";
import { pool } from "../../db/index.js";
import { sha256, newId } from "./util.js";

export const ROLES = ["viewer", "operator", "approver", "admin"];

const GRANTS = {
  viewer: ["read"],
  operator: ["read", "executions:create", "executions:control", "benchmarks:run", "memory:write"],
  approver: ["read", "approvals:decide"],
  admin: ["*"],
};

export class AuthError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const authMode = () => {
  const m = String(process.env.AEGIS_AUTH || "required").toLowerCase();
  return m === "disabled" ? "disabled" : "required";
};

/** Effective auth mode. Disabling auth is refused in production. */
export function authConfig() {
  const mode = authMode();
  if (mode === "disabled" && process.env.NODE_ENV === "production") {
    return { mode: "required", warning: "AEGIS_AUTH=disabled is ignored when NODE_ENV=production" };
  }
  return { mode, warning: mode === "disabled" ? "authentication DISABLED (development only): every request acts as a local admin" : null };
}

export const LOCAL_DEV_PRINCIPAL = Object.freeze({ id: "local-dev", name: "local-dev (auth disabled)", role: "admin", workspaces: ["*"], dev: true });

/**
 * Pure authorization decision.
 * @param {object} principal { id, role, workspaces }
 * @param {string} perm      e.g. "read", "executions:control"
 * @param {object} [res]     { workspace, ownerId } of the resource, when there is one
 */
export function can(principal, perm, res = {}) {
  if (!principal || !ROLES.includes(principal.role)) return { ok: false, reason: "unknown principal" };
  const grants = GRANTS[principal.role];
  const admin = grants.includes("*");
  if (!admin && !grants.includes(perm)) return { ok: false, reason: `role '${principal.role}' lacks '${perm}'` };
  if (res.workspace && !inScope(principal, res.workspace)) return { ok: false, reason: `workspace '${res.workspace}' is outside this token's scope` };
  if (perm === "executions:control" && !admin && res.ownerId && res.ownerId !== principal.id) {
    return { ok: false, reason: "operators may only control executions they created" };
  }
  if (perm === "approvals:decide" && res.ownerId && res.ownerId === principal.id && separationOfDuties() && !principal.dev) {
    return { ok: false, reason: "separation of duties: the creator of an execution cannot approve its actions (AEGIS_APPROVAL_SEPARATION=1)" };
  }
  return { ok: true };
}

export const inScope = (principal, workspace) => principal.workspaces?.includes("*") || principal.workspaces?.includes(workspace);
export const separationOfDuties = () => process.env.AEGIS_APPROVAL_SEPARATION === "1";

// ---------------------------------------------------------------- tokens

const PREFIX = "aeg_";
export const hashToken = (t) => sha256(`aegisrun-token:${t}`);

export async function createToken({ name, role, workspaces = ["*"], expiresInDays = null }) {
  if (!ROLES.includes(role)) throw new Error(`role must be one of ${ROLES.join(", ")}`);
  if (!name || typeof name !== "string" || name.length > 100) throw new Error("name is required (max 100 chars)");
  if (!Array.isArray(workspaces) || !workspaces.length || workspaces.some((w) => typeof w !== "string" || !w)) throw new Error("workspaces must be a non-empty list");
  const id = newId("tok");
  const token = `${PREFIX}${crypto.randomBytes(24).toString("base64url")}`;
  await pool.query(
    `INSERT INTO api_tokens (id, name, token_hash, role, workspaces, expires_at) VALUES ($1, $2, $3, $4, $5, CASE WHEN $6::int IS NULL THEN NULL ELSE now() + ($6::int || ' days')::interval END)`,
    [id, name, hashToken(token), role, JSON.stringify(workspaces), expiresInDays],
  );
  return { id, name, role, workspaces, token };
}

export async function listTokens() {
  const r = await pool.query(`SELECT id, name, role, workspaces, created_at, last_used_at, expires_at, revoked_at FROM api_tokens ORDER BY created_at`);
  return r.rows.map((x) => ({ id: x.id, name: x.name, role: x.role, workspaces: x.workspaces, createdAt: x.created_at, lastUsedAt: x.last_used_at, expiresAt: x.expires_at, revokedAt: x.revoked_at }));
}

export async function revokeToken(id) {
  const r = await pool.query(`UPDATE api_tokens SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL RETURNING id`, [id]);
  return r.rowCount === 1;
}

export async function countActiveTokens() {
  return (await pool.query(`SELECT count(*)::int n FROM api_tokens WHERE revoked_at IS NULL`)).rows[0].n;
}

export async function principalFromToken(token) {
  if (typeof token !== "string" || !token.startsWith(PREFIX) || token.length > 200) return null;
  const r = await pool.query(
    `UPDATE api_tokens SET last_used_at = now() WHERE token_hash = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())
     RETURNING id, name, role, workspaces`,
    [hashToken(token)],
  );
  const x = r.rows[0];
  return x ? { id: x.id, name: x.name, role: x.role, workspaces: x.workspaces } : null;
}

/** Extract the credential: Authorization: Bearer <token>, or the aegis_session cookie set by /api/auth/session. */
export function credentialFrom(headers) {
  const h = headers.get("authorization") || "";
  const m = /^Bearer\s+(\S+)$/i.exec(h);
  if (m) return { token: m[1], via: "bearer" };
  const cookie = headers.get("cookie") || "";
  const c = /(?:^|;\s*)aegis_session=([^;]+)/.exec(cookie);
  if (c) return { token: decodeURIComponent(c[1]), via: "cookie" };
  return null;
}

/**
 * Authenticate a request. Cookie-authenticated state-changing requests must come from the same origin (CSRF defence in
 * addition to SameSite=Strict). Returns the principal or throws AuthError.
 */
export async function authenticate(req) {
  const cfg = authConfig();
  if (cfg.mode === "disabled") return LOCAL_DEV_PRINCIPAL;
  const cred = credentialFrom(req.headers);
  if (!cred) throw new AuthError(401, "authentication required: send 'Authorization: Bearer <token>' (create one with `npm run aegisrun -- token create`)");
  if (cred.via === "cookie" && !["GET", "HEAD", "OPTIONS"].includes(req.method)) {
    const origin = req.headers.get("origin");
    const host = req.headers.get("host");
    if (!origin || !host || new URL(origin).host !== host) throw new AuthError(403, "cross-origin request rejected");
  }
  const p = await principalFromToken(cred.token);
  if (!p) throw new AuthError(401, "invalid, expired or revoked token");
  return p;
}

// ---------------------------------------------------------------- rate limiting (shared across instances via PostgreSQL)

export const RATE_LIMITS = () => ({
  read: Number(process.env.AEGIS_RATE_LIMIT_READ_PER_MIN || 600),
  write: Number(process.env.AEGIS_RATE_LIMIT_WRITE_PER_MIN || 60),
  auth_fail: Number(process.env.AEGIS_RATE_LIMIT_AUTH_FAIL_PER_MIN || 20),
});

/** Fixed one-minute window. Returns { ok, remaining, limit, resetSeconds }. */
export async function rateLimit(key, bucket) {
  const limit = RATE_LIMITS()[bucket];
  if (!limit || limit <= 0) return { ok: true, remaining: Infinity, limit: 0, resetSeconds: 0 };
  const r = await pool.query(
    `INSERT INTO rate_limits (key, window_start, count) VALUES ($1, date_trunc('minute', now()), 1)
     ON CONFLICT (key, window_start) DO UPDATE SET count = rate_limits.count + 1
     RETURNING count, 60 - extract(second from now())::int AS reset`,
    [`${bucket}:${key}`],
  );
  if (Math.random() < 0.01) pool.query(`DELETE FROM rate_limits WHERE window_start < now() - interval '10 minutes'`).catch(() => {});
  const count = r.rows[0].count;
  return { ok: count <= limit, remaining: Math.max(0, limit - count), limit, resetSeconds: r.rows[0].reset };
}

/** Current-window count for a key without adding to it (used so a successful sign-in never counts as a failure). */
export async function rateLimitPeek(key, bucket) {
  const limit = RATE_LIMITS()[bucket];
  if (!limit || limit <= 0) return { ok: true, limit: 0, resetSeconds: 0 };
  const r = await pool.query(`SELECT count, 60 - extract(second from now())::int AS reset FROM rate_limits WHERE key = $1 AND window_start = date_trunc('minute', now())`, [`${bucket}:${key}`]);
  const count = r.rows[0]?.count ?? 0;
  return { ok: count < limit, limit, resetSeconds: r.rows[0]?.reset ?? 60 - new Date().getSeconds() };
}

export const clientKey = (req) => (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || req.headers.get("x-real-ip") || "local";
