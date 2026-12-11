import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateManifest, registerTool, unregisterTool, toolManifest, listToolManifests, catalogFor, loadPlugins, checkOutput } from "../../src/lib/harness/tool-registry.js";
import { decide, validateArgs, executeTool } from "../../src/lib/harness/tools.js";

const good = { name: "word_count", version: "1.0.0", description: "Count words in a string.", inputSchema: { type: "object", required: ["text"], properties: { text: { type: "string" } } }, permissions: [], risk: "LOW", timeoutMs: 1000, sideEffect: "none", idempotent: true };

test("every built-in tool has a complete manifest", () => {
  const ms = listToolManifests().filter((m) => m.source === "builtin");
  assert.ok(ms.length >= 20);
  for (const m of ms) {
    assert.equal(m.version, "1.0.0", m.name);
    assert.ok(["none", "workspace", "external"].includes(m.sideEffect), m.name);
    assert.equal(typeof m.idempotent, "boolean", m.name);
    assert.ok(m.timeoutMs > 0 && m.inputSchema?.type === "object" && Array.isArray(m.permissions), m.name);
  }
  assert.equal(toolManifest("crustdata_company_enrich").sideEffect, "external");
  assert.equal(toolManifest("shell").idempotent, false);
});

test("manifest validation rejects incomplete or unsafe declarations", () => {
  assert.deepEqual(validateManifest(good), []);
  const bad = (patch, re) => assert.match(validateManifest({ ...good, ...patch }).join(" | "), re);
  bad({ name: "Bad Name" }, /name must match/);
  bad({ version: "1.0" }, /semver/);
  bad({ permissions: ["root"] }, /unknown permission 'root'/);
  bad({ risk: "SOMEWHAT" }, /risk must be/);
  bad({ timeoutMs: 10 }, /timeoutMs/);
  bad({ sideEffect: "external" }, /must declare net:external/);
  bad({ sideEffect: "external", permissions: ["net:external"], idempotent: false, risk: "MEDIUM" }, /non-idempotent external tools must be HIGH or CRITICAL/);
  bad({ inputSchema: { type: "array" } }, /inputSchema/);
});

test("registration: collisions with built-ins are refused; registered tools work through policy and dispatch", async () => {
  assert.throws(() => registerTool({ ...good, name: "read_file" }, () => {}), /already registered \(builtin/);
  registerTool(good, async (a) => ({ ok: true, output: String(a.text.split(/\s+/).length) }));
  try {
    assert.throws(() => registerTool(good, () => {}), /already registered/);
    assert.equal(toolManifest("word_count").source, "plugin");
    assert.equal(decide({ tool: "word_count", args: { text: "a b" }, mode: "autonomous", profile: "standard" }).action, "allow");
    const r = await executeTool("word_count", { text: "a b c" }, { root: os.tmpdir() });
    assert.equal(r.output, "3");
  } finally {
    unregisterTool("word_count");
  }
  assert.equal(toolManifest("word_count"), null);
  assert.equal(unregisterTool("read_file"), false, "built-ins cannot be unregistered");
});

test("MCP tools are hidden from the model unless their server is enabled for the execution, and need the mcp grant", () => {
  registerTool({ ...good, name: "mcp__docs__search", server: "docs", permissions: ["mcp"], risk: "HIGH", sideEffect: "external", idempotent: false }, async () => ({ ok: true, output: "" }), { source: "mcp" });
  try {
    assert.ok(!catalogFor().some((t) => t.name === "mcp__docs__search"));
    assert.ok(catalogFor({ enabledMcp: ["docs"] }).some((t) => t.name === "mcp__docs__search"));
    assert.equal(decide({ tool: "mcp__docs__search", args: {}, mode: "autonomous", profile: "research" }).action, "deny");
    assert.equal(decide({ tool: "mcp__docs__search", args: {}, mode: "autonomous", profile: "standard", grants: ["mcp"] }).action, "approve");
  } finally {
    unregisterTool("mcp__docs__search");
  }
});

test("plugins: valid ones load, broken ones are reported without blocking others, outputSchema is enforced", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aegplug-"));
  fs.writeFileSync(path.join(dir, "a-good.mjs"), `export default { manifest: { name: "plug_upper", version: "0.2.0", description: "Uppercase a string.", inputSchema: { type: "object", required: ["s"], properties: { s: { type: "string" } } }, outputSchema: { type: "object", required: ["value"], properties: { value: { type: "string" } } }, permissions: [], risk: "LOW", timeoutMs: 1000, sideEffect: "none", idempotent: true }, run: async (a) => ({ ok: true, output: JSON.stringify({ value: a.s.toUpperCase() }) }) };`);
  fs.writeFileSync(path.join(dir, "b-bad.mjs"), `export default { manifest: { name: "plug_bad", version: "x", description: "bad", inputSchema: {}, permissions: ["sudo"], risk: "LOW", timeoutMs: 1, sideEffect: "none", idempotent: true }, run: async () => ({ ok: true, output: "" }) };`);
  fs.writeFileSync(path.join(dir, "c-throws.mjs"), `throw new Error("boom at import");`);
  try {
    const r = await loadPlugins(dir);
    assert.deepEqual(r.loaded, ["plug_upper"]);
    assert.equal(r.errors.length, 2);
    assert.match(r.errors.find((e) => e.file === "b-bad.mjs").error, /semver.*unknown permission 'sudo'|unknown permission 'sudo'/s);
    assert.equal(toolManifest("plug_upper").version, "0.2.0");
    assert.deepEqual(checkOutput("plug_upper", JSON.stringify({ value: "X" }), validateArgs), []);
    assert.ok(checkOutput("plug_upper", JSON.stringify({ nope: 1 }), validateArgs).length > 0);
    assert.ok(checkOutput("plug_upper", "not json", validateArgs).length > 0);
  } finally {
    unregisterTool("plug_upper");
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
