import { recoverOrphans, getExecution } from "./harness/orchestrator.js";
import { ensureInlineWorker } from "./harness/worker.js";
import { authenticate, can, rateLimit, clientKey, AuthError, inScope, credentialFrom } from "./harness/auth.js";

export const json = (data, status = 200, headers = {}) => Response.json(data, { status, headers });
export const bad = (message, status = 400) => Response.json({ error: message }, { status });

let booted = false;
/**
 * Called by API routes. Starts the in-process worker when AEGIS_INLINE_WORKER=1 (local single-process mode) and
 * re-queues orphaned executions once. Executions are always driven by a worker via the queue, never by the request.
 */
export async function boot() {
  try {
    ensureInlineWorker();
    if (!booted) {
      booted = true;
      await recoverOrphans();
    }
  } catch (e) {
    console.error("boot failed", e);
  }
}

/**
 * Authenticate, rate-limit and authorize a request.
 * Returns { principal } or a Response (401/403/429) that the route must return as is.
 * opts.resource: { workspace, ownerId }   opts.global: true for aggregate endpoints that span all workspaces.
 */
export async function guard(req, perm, { resource, global = false } = {}) {
  let principal;
  try {
    principal = await authenticate(req);
  } catch (e) {
    if (!(e instanceof AuthError)) throw e;
    // A request with no credential at all (a page polling before sign-in) is not a guessing attempt; don't count it.
    if (!credentialFrom(req.headers)) return json({ error: e.message }, e.status);
    const rl = await rateLimit(clientKey(req), "auth_fail");
    if (!rl.ok) return json({ error: "too many failed authentication attempts" }, 429, { "Retry-After": String(rl.resetSeconds) });
    return json({ error: e.message }, e.status);
  }
  const bucket = ["GET", "HEAD", "OPTIONS"].includes(req.method) ? "read" : "write";
  const rl = await rateLimit(principal.id, bucket);
  if (!rl.ok) return json({ error: `rate limit exceeded (${rl.limit} ${bucket} requests per minute)` }, 429, { "Retry-After": String(rl.resetSeconds) });
  if (global && !principal.workspaces.includes("*")) return bad("this endpoint aggregates all workspaces and requires a token scoped to '*'", 403);
  const d = can(principal, perm, resource);
  if (!d.ok) return bad(`forbidden: ${d.reason}`, 403);
  return { principal };
}

/** guard() for routes on one execution: loads it, 404s if missing or out of scope, checks ownership rules. */
export async function guardExecution(req, perm, id) {
  const g = await guard(req, perm);
  if (g instanceof Response) return g;
  const ex = typeof id === "string" && id.length < 100 ? await getExecution(id) : null;
  // Out-of-scope executions are reported as missing, so their existence does not leak.
  if (!ex || !inScope(g.principal, ex.workspace)) return bad("execution not found", 404);
  const d = can(g.principal, perm, { workspace: ex.workspace, ownerId: ex.createdBy });
  if (!d.ok) return bad(`forbidden: ${d.reason}`, 403);
  return { ...g, ex };
}

export const denied = (g) => g instanceof Response;
