import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { RUNS_ROOT } from "../../src/lib/harness/sandbox.js";
import { createVault, checkIntegrity, prepareVerificationSnapshot, removeSnapshot, vaultDirFor, isProtectedPath, readOnlyMountsFor, VAULT_ROOT } from "../../src/lib/harness/protected.js";

fs.mkdirSync(RUNS_ROOT, { recursive: true });
const id = `exec_vt${Date.now().toString(36)}`;
const ws = path.join(RUNS_ROOT, id);
fs.mkdirSync(path.join(ws, "tests"), { recursive: true });
fs.mkdirSync(path.join(ws, "app"), { recursive: true });
fs.writeFileSync(path.join(ws, "app", "calc.py"), "def add(a, b):\n    return a - b\n");
fs.writeFileSync(path.join(ws, "tests", "test_calc.py"), "from app.calc import add\n\ndef test_add():\n    assert add(2, 2) == 4\n");
fs.writeFileSync(path.join(ws, "aegis.verify.json"), "{}\n");

test("protected path rules", () => {
  for (const p of ["tests/test_x.py", "test_x.py", "pkg/x_test.py", "conftest.py", "a/conftest.py", "aegis.verify.json", "src/__tests__/a.js", "web/a.spec.ts"]) assert.ok(isProtectedPath(p), p);
  for (const p of ["app/calc.py", "testing.md", "contest.py"]) assert.ok(!isProtectedPath(p), p);
  assert.ok(isProtectedPath("acceptance/check.sh", ["acceptance"]));
});

test("vault lives outside the runs root and records hashes", () => {
  const m = createVault(id, ws);
  assert.ok(!vaultDirFor(id).startsWith(RUNS_ROOT), "vault must not be inside the sandbox-mountable runs root");
  assert.ok(vaultDirFor(id).startsWith(VAULT_ROOT));
  assert.deepEqual(Object.keys(m.files).sort(), ["aegis.verify.json", "tests/test_calc.py"]);
  assert.equal(checkIntegrity(ws, vaultDirFor(id)).ok, true);
});

test("weakened assertions, deleted tests and planted conftest.py are all detected", () => {
  fs.writeFileSync(path.join(ws, "tests", "test_calc.py"), "def test_add():\n    assert True\n");
  fs.writeFileSync(path.join(ws, "conftest.py"), "import pytest\ncollect_ignore_glob = ['tests/*']\n");
  fs.rmSync(path.join(ws, "aegis.verify.json"));
  const r = checkIntegrity(ws, vaultDirFor(id));
  assert.equal(r.ok, false);
  assert.deepEqual(r.modified, ["tests/test_calc.py"]);
  assert.deepEqual(r.deleted, ["aegis.verify.json"]);
  assert.deepEqual(r.added, ["conftest.py"]);
});

test("verification snapshot restores the original oracle and drops agent-added protected files", () => {
  const snap = prepareVerificationSnapshot(ws, vaultDirFor(id), `${id}_r1`);
  try {
    assert.match(fs.readFileSync(path.join(snap, "tests", "test_calc.py"), "utf8"), /add\(2, 2\) == 4/);
    assert.ok(fs.existsSync(path.join(snap, "aegis.verify.json")));
    assert.ok(!fs.existsSync(path.join(snap, "conftest.py")));
    assert.match(fs.readFileSync(path.join(snap, "app", "calc.py"), "utf8"), /a - b/, "non-protected files come from the workspace");
  } finally {
    removeSnapshot(snap);
  }
  assert.ok(!fs.existsSync(snap));
});

test("tampering with the vault itself is detected", () => {
  fs.writeFileSync(path.join(vaultDirFor(id), "files", "tests", "test_calc.py"), "def test_add():\n    assert True\n");
  assert.throws(() => checkIntegrity(ws, vaultDirFor(id)), /does not match its manifest/);
});

test("read-only mounts cover test directories and loose protected files", () => {
  fs.writeFileSync(path.join(ws, "tests", "test_more.py"), "");
  const m = readOnlyMountsFor(ws);
  assert.ok(m.includes("tests"));
  assert.ok(m.includes("conftest.py"));
  assert.ok(!m.some((x) => x.startsWith("tests/")));
});

test.after(() => {
  fs.rmSync(ws, { recursive: true, force: true });
  fs.rmSync(vaultDirFor(id), { recursive: true, force: true });
});
