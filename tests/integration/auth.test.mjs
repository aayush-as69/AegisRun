// Authentication, authorization and rate limiting on the real request guard and database.
import test from "node:test";
import assert from "node:assert/strict";
import { createToken, revokeToken, principalFromToken, rateLimit, listTokens } from "../../src/lib/harness/auth.js";
import { guard, guardExecution } from "../../src/lib/api.js";
import * as o from "../../src/lib/harness/orchestrator.js";
import { pool } from "./helpers.mjs";

process.env.AEGIS_QUIET = "1";
delete process.env.AEGIS_AUTH; // default: required
const req = (headers = {}, method = "GET", url = "http://localhost:3000/api/x") => new Request(url, { method, headers });
const bearer = (t) => ({ authorization: `Bearer ${t}` });

let admin, operatorA, operatorB, viewerScoped, approver;
test.before(async () => {
  admin = await createToken({ name: "t-admin", role: "admin" });
  operatorA = await createToken({ name: "t-op-a", role: "operator" });
  operatorB = await createToken({ name: "t-op-b", role: "operator" });
  viewerScoped = await createToken({ name: "t-viewer", role: "viewer", workspaces: ["research-sandbox"] });
  approver = await createToken({ name: "t-approver", role: "approver" });
});

test("tokens are stored only as hashes and can be revoked", async () => {
  const rows = (await pool.query("select token_hash from api_tokens where id=$1", [admin.id])).rows;
  assert.notEqual(rows[0].token_hash, admin.token);
  assert.ok(!JSON.stringify(await listTokens()).includes(admin.token));
  const tmp = await createToken({ name: "t-tmp", role: "viewer" });
  assert.ok(await principalFromToken(tmp.token));
  assert.equal(await revokeToken(tmp.id), true);
  assert.equal(await principalFromToken(tmp.token), null);
});

test("expired tokens are rejected", async () => {
  const t = await createToken({ name: "t-exp", role: "viewer", expiresInDays: 1 });
  await pool.query("update api_tokens set expires_at = now() - interval '1 minute' where id=$1", [t.id]);
  assert.equal(await principalFromToken(t.token), null);
});

test("no credential -> 401; bad credential -> 401; valid -> principal", async () => {
  assert.equal((await guard(req(), "read")).status, 401);
  assert.equal((await guard(req(bearer("aeg_notavalidtoken")), "read")).status, 401);
  const g = await guard(req(bearer(operatorA.token)), "read");
  assert.equal(g.principal.id, operatorA.id);
});

test("role checks return 403", async () => {
  assert.equal((await guard(req(bearer(viewerScoped.token), "POST"), "executions:create")).status, 403);
  assert.equal((await guard(req(bearer(operatorA.token), "POST"), "approvals:decide")).status, 403);
  assert.equal((await guard(req(bearer(operatorA.token), "POST"), "admin:tokens")).status, 403);
  assert.ok((await guard(req(bearer(approver.token), "POST"), "approvals:decide")).principal);
});

test("aggregate endpoints need an all-workspace token", async () => {
  assert.equal((await guard(req(bearer(viewerScoped.token)), "read", { global: true })).status, 403);
});

test("execution routes: out-of-scope is 404, operators control only their own", async () => {
  const id = await o.createExecution({ task: "Inspect this repository and fix the failing tests.", workspace: "demo-repo", mode: "observe", profile: "strict", provider: "mock", createdBy: operatorA.id });
  assert.equal((await guardExecution(req(bearer(viewerScoped.token)), "read", id)).status, 404, "scoped viewer must not see demo-repo executions");
  assert.ok((await guardExecution(req(bearer(operatorB.token)), "read", id)).ex, "other operators can read");
  assert.equal((await guardExecution(req(bearer(operatorB.token), "POST"), "executions:control", id)).status, 403);
  assert.ok((await guardExecution(req(bearer(operatorA.token), "POST"), "executions:control", id)).ex);
  assert.ok((await guardExecution(req(bearer(admin.token), "POST"), "executions:control", id)).ex);
  assert.equal((await guardExecution(req(bearer(admin.token)), "read", "exec_doesnotexist")).status, 404);
  await o.cancelExecution(id, "test cleanup");
});

test("cookie sessions must be same-origin for state-changing requests", async () => {
  const cookie = { cookie: `aegis_session=${operatorA.token}`, host: "localhost:3000" };
  assert.ok((await guard(req(cookie), "read")).principal, "GET with cookie is fine");
  assert.equal((await guard(req({ ...cookie }, "POST"), "executions:create")).status, 403, "no Origin header");
  assert.equal((await guard(req({ ...cookie, origin: "https://evil.example" }, "POST"), "executions:create")).status, 403);
  assert.ok((await guard(req({ ...cookie, origin: "http://localhost:3000" }, "POST"), "executions:create")).principal);
});

test("rate limits are enforced per principal and shared through the database", async () => {
  process.env.AEGIS_RATE_LIMIT_WRITE_PER_MIN = "3";
  try {
    const t = await createToken({ name: "t-rl", role: "operator" });
    const results = [];
    for (let i = 0; i < 5; i++) results.push(await guard(req(bearer(t.token), "POST"), "executions:create"));
    assert.equal(results.filter((r) => r.principal).length, 3);
    const limited = results.find((r) => r instanceof Response);
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get("retry-after")) >= 0);
  } finally {
    delete process.env.AEGIS_RATE_LIMIT_WRITE_PER_MIN;
  }
});

test("repeated failed sign-ins from one client are throttled", async () => {
  process.env.AEGIS_RATE_LIMIT_AUTH_FAIL_PER_MIN = "2";
  try {
    const h = { "x-forwarded-for": `203.0.113.${Math.floor(Math.random() * 250) + 1}-${Date.now()}` };
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push((await guard(req({ ...h, ...bearer(`aeg_wrong${i}`) }), "read")).status);
    assert.deepEqual(codes, [401, 401, 429, 429]);
  } finally {
    delete process.env.AEGIS_RATE_LIMIT_AUTH_FAIL_PER_MIN;
  }
});

test("successful sign-ins and requests without credentials never count as failed attempts", async () => {
  const { POST: signIn } = await import("../../src/app/api/auth/session/route.js");
  process.env.AEGIS_RATE_LIMIT_AUTH_FAIL_PER_MIN = "2";
  try {
    const { token } = await createToken({ name: `rl-${Date.now()}`, role: "viewer" });
    const ip = `198.51.100.${Math.floor(Math.random() * 250) + 1}-${Date.now()}`;
    const post = (t) => signIn(new Request("http://localhost:3000/api/auth/session", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": ip }, body: JSON.stringify({ token: t }) }));
    for (let i = 0; i < 5; i++) assert.equal((await post(token)).status, 200, "valid sign-ins are not throttled");
    for (let i = 0; i < 5; i++) assert.equal((await guard(req({ "x-forwarded-for": ip }), "read")).status, 401, "no credential: 401, never 429");
    assert.deepEqual([(await post("aeg_bad1")).status, (await post("aeg_bad2")).status, (await post("aeg_bad3")).status], [401, 401, 429]);
    assert.equal((await post(token)).status, 429, "once blocked, the client is refused until the window resets");
  } finally {
    delete process.env.AEGIS_RATE_LIMIT_AUTH_FAIL_PER_MIN;
  }
});

test("approval decisions record who decided", async () => {
  const aid = `appr_t${Date.now().toString(36)}`;
  await pool.query("insert into approvals (id, execution_id, tool, action_hash, risk, status) values ($1, 'exec_authtest', 'delete_file', 'h', 'HIGH', 'pending')", [aid]);
  assert.equal(await o.decideApproval(aid, "approve", "ok", null, { id: approver.id, name: "t-approver" }), "approved");
  const r = (await pool.query("select decided_by, decided_by_id, status from approvals where id=$1", [aid])).rows[0];
  assert.deepEqual(r, { decided_by: "t-approver", decided_by_id: approver.id, status: "approved" });
  await assert.rejects(() => o.decideApproval(aid, "reject", "", null, { id: admin.id, name: "t-admin" }), /immutable/);
});

test.after(() => pool.end());
