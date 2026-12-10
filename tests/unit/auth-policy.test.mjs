import test from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL ||= "postgresql://unused@127.0.0.1:1/unused"; // auth.js imports the pool lazily; no query is made here
const { can, credentialFrom, authConfig, ROLES } = await import("../../src/lib/harness/auth.js");

const P = (role, workspaces = ["*"], id = `tok_${role}`) => ({ id, role, workspaces });

test("role grants", () => {
  const matrix = {
    read: { viewer: true, operator: true, approver: true, admin: true },
    "executions:create": { viewer: false, operator: true, approver: false, admin: true },
    "executions:control": { viewer: false, operator: true, approver: false, admin: true },
    "approvals:decide": { viewer: false, operator: false, approver: true, admin: true },
    "benchmarks:run": { viewer: false, operator: true, approver: false, admin: true },
    "admin:tokens": { viewer: false, operator: false, approver: false, admin: true },
    "integrations:probe": { viewer: false, operator: false, approver: false, admin: true },
  };
  for (const [perm, roles] of Object.entries(matrix)) for (const r of ROLES) assert.equal(can(P(r), perm).ok, roles[r], `${r} ${perm}`);
});

test("workspace scope applies to every role, admin included", () => {
  assert.equal(can(P("operator", ["demo-repo"]), "executions:create", { workspace: "demo-repo" }).ok, true);
  assert.equal(can(P("operator", ["demo-repo"]), "executions:create", { workspace: "research-sandbox" }).ok, false);
  assert.equal(can(P("admin", ["demo-repo"]), "read", { workspace: "research-sandbox" }).ok, false);
});

test("operators control only their own executions; admins any", () => {
  assert.equal(can(P("operator", ["*"], "tok_a"), "executions:control", { ownerId: "tok_a" }).ok, true);
  assert.equal(can(P("operator", ["*"], "tok_a"), "executions:control", { ownerId: "tok_b" }).ok, false);
  assert.equal(can(P("admin", ["*"], "tok_c"), "executions:control", { ownerId: "tok_b" }).ok, true);
});

test("separation of duties blocks approving your own execution when enabled", () => {
  const saved = process.env.AEGIS_APPROVAL_SEPARATION;
  process.env.AEGIS_APPROVAL_SEPARATION = "1";
  try {
    assert.equal(can(P("approver", ["*"], "tok_x"), "approvals:decide", { ownerId: "tok_x" }).ok, false);
    assert.equal(can(P("admin", ["*"], "tok_x"), "approvals:decide", { ownerId: "tok_x" }).ok, false);
    assert.equal(can(P("approver", ["*"], "tok_x"), "approvals:decide", { ownerId: "tok_y" }).ok, true);
  } finally {
    if (saved === undefined) delete process.env.AEGIS_APPROVAL_SEPARATION;
    else process.env.AEGIS_APPROVAL_SEPARATION = saved;
  }
});

test("unknown roles get nothing", () => {
  assert.equal(can({ id: "x", role: "root", workspaces: ["*"] }, "read").ok, false);
  assert.equal(can(null, "read").ok, false);
});

test("credentials come from the bearer header or the session cookie", () => {
  assert.deepEqual(credentialFrom(new Headers({ authorization: "Bearer aeg_abc" })), { token: "aeg_abc", via: "bearer" });
  assert.deepEqual(credentialFrom(new Headers({ cookie: "x=1; aegis_session=aeg_def" })), { token: "aeg_def", via: "cookie" });
  assert.equal(credentialFrom(new Headers({ authorization: "Basic abc" })), null);
});

test("auth cannot be disabled in production", () => {
  const saved = { a: process.env.AEGIS_AUTH, n: process.env.NODE_ENV };
  process.env.AEGIS_AUTH = "disabled";
  process.env.NODE_ENV = "production";
  try {
    assert.equal(authConfig().mode, "required");
    process.env.NODE_ENV = "development";
    assert.equal(authConfig().mode, "disabled");
  } finally {
    for (const [k, v] of [["AEGIS_AUTH", saved.a], ["NODE_ENV", saved.n]]) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
});
