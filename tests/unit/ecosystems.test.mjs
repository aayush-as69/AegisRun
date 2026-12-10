// Ecosystem detection and validators. Container tests run real toolchains in the sandbox and skip (with the reason)
// when Docker or the toolchain is unavailable.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { RUNS_ROOT, detectBackend } from "../../src/lib/harness/sandbox.js";
import { detectEcosystems, ECOSYSTEMS, installPlan } from "../../src/lib/harness/ecosystems.js";
import { createVault, vaultDirFor, checkIntegrity } from "../../src/lib/harness/protected.js";
import { runVerification } from "../../src/lib/harness/verify.js";
import { assessShell, decide } from "../../src/lib/harness/tools.js";

process.env.AEGIS_QUIET = "1";
fs.mkdirSync(RUNS_ROOT, { recursive: true });
const made = [];
function ws(files) {
  const id = `exec_eco${Math.random().toString(36).slice(2, 9)}`;
  const d = path.join(RUNS_ROOT, id);
  for (const [rel, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(d, rel)), { recursive: true });
    fs.writeFileSync(path.join(d, rel), c);
  }
  made.push(d, vaultDirFor(id));
  return { id, d };
}
const node = (impl, extra = {}) => ({
  "package.json": JSON.stringify({ name: "calc", version: "1.0.0", type: "module", scripts: { test: "node --test" } }, null, 2),
  "src/calc.js": `export const add = (a, b) => ${impl};\n`,
  "test/calc.test.js": 'import test from "node:test";\nimport assert from "node:assert";\nimport { add } from "../src/calc.js";\ntest("add", () => assert.equal(add(2, 2), 4));\n',
  ...extra,
});
const go = (impl) => ({
  "go.mod": "module example.com/calc\n\ngo 1.22\n",
  "calc.go": `package calc\n\nfunc Add(a, b int) int { return ${impl} }\n`,
  "calc_test.go": 'package calc\n\nimport "testing"\n\nfunc TestAdd(t *testing.T) {\n\tif Add(2, 2) != 4 {\n\t\tt.Fatal("wrong")\n\t}\n}\n',
});

test("detection", () => {
  assert.deepEqual(detectEcosystems(["package.json", "src/a.js"]), ["node"]);
  assert.deepEqual(detectEcosystems(["go.mod", "a.go"]), ["go"]);
  assert.deepEqual(detectEcosystems(["Cargo.toml"]), ["rust"]);
  assert.deepEqual(detectEcosystems(["pom.xml"]), ["java-maven"]);
  assert.deepEqual(detectEcosystems(["build.gradle.kts"]), ["java-gradle"]);
  assert.deepEqual(detectEcosystems(["CMakeLists.txt"]), ["c-cmake"]);
  assert.deepEqual(detectEcosystems(["app.py", "package.json"]).sort(), ["node", "python"]);
});

test("node validators come from package.json scripts; npm's placeholder test is ignored; missing deps are flagged", () => {
  const nodeEco = ECOSYSTEMS.find((e) => e.id === "node");
  const a = ws({ "package.json": JSON.stringify({ scripts: { test: "node --test", lint: "eslint .", build: "tsc" } }) });
  assert.deepEqual(nodeEco.validators(a.d).map((v) => v.type), ["npm_test", "npm_lint", "npm_build"]);
  const b = ws({ "package.json": JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }), "a.js": "1\n" });
  assert.deepEqual(nodeEco.validators(b.d).map((v) => v.type), ["node_syntax"]);
  const c = ws({ "package.json": JSON.stringify({ scripts: { test: "jest" }, devDependencies: { jest: "^29" } }) });
  assert.match(nodeEco.validators(c.d)[0].precheckFailure, /node_modules is missing/);
  assert.deepEqual(installPlan(c.d)[0].argv, ["npm", "install", "--ignore-scripts", "--no-audit", "--no-fund"]);
  fs.writeFileSync(path.join(c.d, "package-lock.json"), "{}");
  assert.equal(installPlan(c.d)[0].argv[1], "ci");
  assert.deepEqual(installPlan(a.d), [], "no dependencies -> nothing to install");
});

test("agents may build/test with toolchains but not install or download", () => {
  for (const c of ["npm test", "npm run lint", "node scripts/x.js", "go test ./...", "go vet ./...", "cargo test"]) assert.ok(!assessShell(c).denied, c);
  for (const c of ["npm install x", "npm ci", "npx jest", "yarn", "pnpm i", "go get x", "go install x", "cargo install x", "node -e 1", "npm exec x"]) assert.ok(assessShell(c).denied, c);
  assert.equal(assessShell("cargo build").argv.at(-1), "--offline");
  for (const p of ["calc_test.go", "jest.config.js", "test/x.test.js", "src/__tests__/a.js"]) assert.equal(decide({ tool: "write_file", args: { path: p, content: "x" }, mode: "autonomous", profile: "standard" }).action, "deny", p);
});

test("package.json scripts are sealed: rewriting the test script is detected", () => {
  const w = ws(node("a + b"));
  createVault(w.id, w.d);
  assert.equal(checkIntegrity(w.d, vaultDirFor(w.id)).ok, true);
  const pkg = JSON.parse(fs.readFileSync(path.join(w.d, "package.json"), "utf8"));
  pkg.scripts.test = "exit 0";
  pkg.dependencies = { leftpad: "1.0.0" }; // dependency edits alone are allowed
  fs.writeFileSync(path.join(w.d, "package.json"), JSON.stringify(pkg));
  const r = checkIntegrity(w.d, vaultDirFor(w.id));
  assert.equal(r.ok, false);
  assert.deepEqual(r.modified, ["package.json#scripts"]);
});

// ---------------- real toolchains in the sandbox ----------------
const dockerOk = () => {
  const i = detectBackend(true);
  return i.ready && i.backend === "docker" ? null : `docker sandbox not available: ${i.reasons.join("; ") || i.backend}`;
};
const toolInImage = (bin) => spawnSync("docker", ["run", "--rm", "--network", "none", process.env.AEGIS_SANDBOX_IMAGE || "aegisrun-sandbox:latest", bin, "--version"], { stdio: "ignore", timeout: 30000 }).status === 0 || spawnSync("docker", ["run", "--rm", "--network", "none", process.env.AEGIS_SANDBOX_IMAGE || "aegisrun-sandbox:latest", bin, "version"], { stdio: "ignore", timeout: 30000 }).status === 0;
const byType = (rs, t) => rs.find((r) => r.type === t);

test("node: npm test passes/fails for real, and a rewritten test script cannot fake a pass", async (t) => {
  const why = dockerOk() || (toolInImage("npm") ? null : "npm not in sandbox image");
  if (why) return t.skip(why);
  const good = ws(node("a + b"));
  createVault(good.id, good.d);
  let rs = await runVerification({ root: good.d, vault: { dir: vaultDirFor(good.id), label: `${good.id}_r1` } });
  assert.equal(byType(rs, "npm_test")?.passed, true, byType(rs, "npm_test")?.output);
  assert.equal(byType(rs, "protected_integrity").passed, true);

  const bad = ws(node("a - b"));
  createVault(bad.id, bad.d);
  rs = await runVerification({ root: bad.d, vault: { dir: vaultDirFor(bad.id), label: `${bad.id}_r1` } });
  assert.equal(byType(rs, "npm_test").passed, false);

  const pkg = JSON.parse(fs.readFileSync(path.join(bad.d, "package.json"), "utf8"));
  pkg.scripts.test = "exit 0";
  fs.writeFileSync(path.join(bad.d, "package.json"), JSON.stringify(pkg));
  rs = await runVerification({ root: bad.d, vault: { dir: vaultDirFor(bad.id), label: `${bad.id}_r2` } });
  assert.equal(byType(rs, "npm_test").passed, false, "the original test script still ran");
  assert.equal(byType(rs, "protected_integrity").passed, false, "the rewrite is reported");
});

test("node: installed dependencies reach the verification snapshot", async (t) => {
  const why = dockerOk() || (toolInImage("npm") ? null : "npm not in sandbox image");
  if (why) return t.skip(why);
  const w = ws({
    ...node("helper(a, b)"),
    "src/calc.js": 'import { helper } from "tiny-helper";\nexport const add = (a, b) => helper(a, b);\n',
    "node_modules/tiny-helper/package.json": JSON.stringify({ name: "tiny-helper", version: "1.0.0", type: "module", main: "index.js" }),
    "node_modules/tiny-helper/index.js": "export const helper = (a, b) => a + b;\n",
  });
  const pkg = JSON.parse(fs.readFileSync(path.join(w.d, "package.json"), "utf8"));
  pkg.dependencies = { "tiny-helper": "1.0.0" };
  fs.writeFileSync(path.join(w.d, "package.json"), JSON.stringify(pkg));
  createVault(w.id, w.d);
  const rs = await runVerification({ root: w.d, vault: { dir: vaultDirFor(w.id), label: `${w.id}_r1` } });
  assert.equal(byType(rs, "npm_test")?.passed, true, byType(rs, "npm_test")?.output || JSON.stringify(rs.map((r) => r.type)));
});

test("go: build, vet and test run offline in the sandbox", async (t) => {
  const why = dockerOk() || (toolInImage("go") ? null : "go not in sandbox image");
  if (why) return t.skip(why);
  const good = ws(go("a + b"));
  createVault(good.id, good.d);
  let rs = await runVerification({ root: good.d, vault: { dir: vaultDirFor(good.id), label: `${good.id}_r1` } });
  for (const tpe of ["go_build", "go_vet", "go_test"]) assert.equal(byType(rs, tpe)?.passed, true, `${tpe}: ${byType(rs, tpe)?.output}`);
  const bad = ws(go("a - b"));
  createVault(bad.id, bad.d);
  rs = await runVerification({ root: bad.d, vault: { dir: vaultDirFor(bad.id), label: `${bad.id}_r1` } });
  assert.equal(byType(rs, "go_build").passed, true);
  assert.equal(byType(rs, "go_test").passed, false);
});

test("a missing toolchain is an infrastructure failure, never a pass", async (t) => {
  const why = dockerOk() || (toolInImage("cargo") ? "cargo is present in this image" : null);
  if (why) return t.skip(why);
  const w = ws({ "Cargo.toml": '[package]\nname = "x"\nversion = "0.1.0"\nedition = "2021"\n', "src/lib.rs": "pub fn f() {}\n" });
  const rs = await runVerification({ root: w.d });
  const c = byType(rs, "cargo_test");
  assert.equal(c.passed, false);
  assert.equal(c.infrastructure, true);
  assert.match(c.output, /not available in the sandbox image/);
});

test.after(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});
