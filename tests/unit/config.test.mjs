import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateConfig, loadConfig, resolvePolicy, TEMPLATE, POLICIES } from "../../src/sdk/config.js";
import YAML from "yaml";

test("the shipped template is valid", () => {
  assert.deepEqual(validateConfig(YAML.parse(TEMPLATE)), []);
});

test("unknown and mistyped keys are errors (a typo cannot silently weaken policy)", () => {
  assert.match(validateConfig({ polcy: "read-only" }).join(), /unknown key 'polcy'/);
  assert.match(validateConfig({ verification: { comands: [] } }).join(), /unknown key 'verification.comands'/);
  assert.match(validateConfig({ budgets: { maxTotalTokens: "lots" } }).join(), /must be number/);
  assert.match(validateConfig({ policy: "yolo" }).join(), /policy must be one of/);
  assert.match(validateConfig({ policy: { mode: "autonomous", profile: "root" } }).join(), /policy.profile/);
  assert.match(validateConfig({ protectedPaths: ["../etc"] }).join(), /relative path/);
});

test("named policies map to mode and profile", () => {
  assert.deepEqual(resolvePolicy("read-only"), { mode: "observe", profile: "strict", name: "read-only" });
  assert.deepEqual(resolvePolicy({ mode: "assisted", profile: "standard" }), { mode: "assisted", profile: "standard", name: "custom" });
  assert.throws(() => resolvePolicy("nope"), /unknown policy/);
  for (const p of Object.values(POLICIES)) assert.ok(p.description);
});

test("YAML and JSON load the same; relative workspace resolves against the config file", () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "aegcfg-"));
  fs.writeFileSync(path.join(d, "aegisrun.yaml"), "task: t\nworkspace: repo\nprovider: mock\n");
  fs.writeFileSync(path.join(d, "aegisrun.json"), JSON.stringify({ task: "t", workspace: "repo", provider: "mock" }));
  const y = loadConfig(path.join(d, "aegisrun.yaml"));
  const j = loadConfig(path.join(d, "aegisrun.json"));
  assert.deepEqual(y, j);
  assert.equal(y.workspace, path.join(d, "repo"));
  fs.writeFileSync(path.join(d, "bad.yaml"), "task: t\nunknown: 1\n");
  assert.throws(() => loadConfig(path.join(d, "bad.yaml")), /unknown key 'unknown'/);
  fs.rmSync(d, { recursive: true, force: true });
});
