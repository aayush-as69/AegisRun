// Context engineering: step-scoped compact tool lists, wire de-duplication, and the repository-intelligence tools.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { STEP_TOOLS, STEP_CONTRACTS, stepContract, TOOL_SCOPE_NOTE, toolsForStep, argSignature, compactTool, fullTool } from "../../src/lib/harness/context-policy.js";
import { wirePayload } from "../../src/lib/harness/adapters/index.js";
import { TOOLS } from "../../src/lib/harness/tools.js";
import { listToolManifests, offerableTools } from "../../src/lib/harness/tool-registry.js";
import { estimateTokens } from "../../src/lib/harness/util.js";

const catalog = listToolManifests();

test("every step kind is offered only tools that exist, and research tools never reach repository steps", () => {
  for (const [kind, names] of Object.entries(STEP_TOOLS)) for (const n of names) assert.ok(TOOLS[n], `${kind}: ${n} is not a tool`);
  for (const kind of ["inspect", "baseline", "cleanup", "fix", "verify"]) {
    const names = toolsForStep(kind, catalog).map((t) => t.name);
    assert.ok(!names.some((n) => /^(crustdata|olostep)_/.test(n)), kind);
  }
  assert.ok(!toolsForStep("verify", catalog).some((t) => ["edit_file", "write_file", "delete_file"].includes(t.name)), "verification cannot be offered edits");
  assert.deepEqual(toolsForStep("research_olostep", catalog).map((t) => t.name).sort(), ["olostep_answer", "olostep_scrape", "olostep_search"]);
  assert.equal(toolsForStep("custom", catalog).length, catalog.length, "unknown kinds get the full catalog");
});

test("plugin and enabled MCP tools are offered where the agent acts, not in baseline or verify", () => {
  const extra = [...catalog, { name: "mcp__s__lookup", source: "mcp", server: "s", description: "x", inputSchema: { type: "object" } }, { name: "word_count", source: "plugin", description: "y", inputSchema: { type: "object" } }];
  for (const k of ["inspect", "fix", "research_olostep"]) assert.ok(toolsForStep(k, extra).some((t) => t.name === "mcp__s__lookup") && toolsForStep(k, extra).some((t) => t.name === "word_count"), k);
  for (const k of ["baseline", "verify", "cleanup"]) assert.ok(!toolsForStep(k, extra).some((t) => t.source === "mcp" || t.source === "plugin"), k);
  assert.ok(!offerableTools({ enabledMcp: [] }).some((t) => t.source === "mcp"));
});

test("compact entries keep names, purposes and argument signatures and are far smaller than full schemas", () => {
  assert.equal(argSignature(TOOLS.read_file.inputSchema), "path: string, maxBytes?: integer");
  assert.equal(argSignature({ type: "object", required: ["m"], properties: { m: { enum: ["a", "b"] }, xs: { type: "array", items: { type: "string" } } } }), 'm: "a"|"b", xs?: string[]');
  const full = catalog.map(fullTool);
  const compact = catalog.map(compactTool);
  assert.deepEqual(compact.map((t) => t.name), full.map((t) => t.name));
  for (const c of compact) assert.ok(c.purpose.length > 0 && c.purpose.length <= 160, c.name);
  const ratio = estimateTokens(JSON.stringify(compact)) / estimateTokens(JSON.stringify(full));
  assert.ok(ratio < 0.6, `compact catalog is ${Math.round(ratio * 100)}% of the full one`);
  assert.deepEqual(fullTool(catalog.find((t) => t.name === "edit_file")).inputSchema, TOOLS.edit_file.inputSchema);
});

test("the wire payload drops the duplicate current step and step actions already in recent actions", () => {
  const a = (id) => ({ id, tool: "read_file", ok: true, output: "x".repeat(100) });
  const ctx = { step: { idx: 2, title: "Fix" }, currentStep: { idx: 2, title: "Fix" }, recentActions: [a("c1"), a("c2")], stepActions: [a("c0"), a("c1"), a("c2")] };
  const w = wirePayload(ctx);
  assert.equal(w.currentStep, undefined);
  assert.deepEqual(w.stepActions.map((x) => x.id), ["c0"]);
  assert.equal(w.stepActionsInRecent, true);
  assert.deepEqual(ctx.stepActions.map((x) => x.id), ["c0", "c1", "c2"], "the caller's context (what the mock and the harness use) is not mutated");
  const all = wirePayload({ step: { idx: 1 }, currentStep: { idx: 3 }, recentActions: [a("c1")], stepActions: [a("c1")] });
  assert.ok(all.currentStep && !all.stepActions, "different steps are both kept; fully duplicated step actions are dropped");
});

test("search_code and find_symbol: literal search, definitions by language, no secrets, dependencies or escapes", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aegis-ri-"));
  const w = (p, c) => (fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true }), fs.writeFileSync(path.join(root, p), c));
  w("shop/cart.py", "class Cart:\n    def total(self):\n        return sum(i.price for i in self.items)\n\n\ndef make_cart():\n    return Cart()\n");
  w("web/cart.ts", "export interface Item { price: number }\nexport function total(items: Item[]) {\n  return items.length;\n}\nconst x = total([]);\n");
  w("svc/main.go", "package main\n\ntype Cart struct{}\n\nfunc (c *Cart) Total() int { return 0 }\n");
  w(".env", "TOKEN=Cart total secret\n");
  w("node_modules/dep/index.js", "function total() {}\n");
  w("bin.dat", Buffer.from([0, 1, 2, 116, 111, 116, 97, 108]));
  const run = (t, a) => TOOLS[t].run(a, { root });

  const s = await run("search_code", { query: "total(" });
  assert.match(s.output, /shop\/cart\.py:2: def total\(self\):/);
  assert.match(s.output, /web\/cart\.ts:5: const x = total\(\[\]\);/);
  assert.ok(!/\.env|node_modules|bin\.dat/.test(s.output), "secrets, dependencies and binaries are not searched");
  assert.match((await run("search_code", { query: "(a+)+$" })).output, /\(no matches\)/, "regex syntax is literal text");
  assert.match((await run("search_code", { query: "cart", ignoreCase: true, wholeWord: true, maxResults: 1 })).output, /first 1 shown/);

  const py = await run("find_symbol", { name: "total" });
  assert.match(py.output, /shop\/cart\.py:2: def total\(self\):/);
  assert.match(py.output, /web\/cart\.ts:2: export function total/);
  assert.ok(!/node_modules/.test(py.output));
  assert.match((await run("find_symbol", { name: "Cart" })).output, /svc\/main\.go:3: type Cart struct/);
  assert.match((await run("find_symbol", { name: "Total" })).output, /svc\/main\.go:5: func \(c \*Cart\) Total/);
  assert.match((await run("find_symbol", { name: "Item" })).output, /web\/cart\.ts:1: export interface Item/);
  assert.match((await run("find_symbol", { name: "nothing_here" })).output, /no definition of nothing_here found/);
  await assert.rejects(run("search_code", { query: "x", path: "../" }), /not permitted/);
  fs.rmSync(root, { recursive: true, force: true });
});

test("schema patterns are enforced for trusted tools, and MCP-supplied patterns are removed rather than run on the host", async () => {
  const { validateArgs } = await import("../../src/lib/harness/tools.js");
  const { cleanServerSchema } = await import("../../src/lib/harness/mcp.js");
  assert.match(validateArgs(TOOLS.find_symbol.inputSchema, { name: "x; rm -rf /" })[0], /does not match/);
  assert.deepEqual(validateArgs(TOOLS.find_symbol.inputSchema, { name: "total_with_tax" }), []);
  assert.match(validateArgs({ type: "object", properties: { a: { type: "string", pattern: "([" } } }, { a: "x" })[0], /invalid pattern/);
  const c = cleanServerSchema({ type: "object", properties: { pattern: { type: "string", pattern: "(a+)+$" }, q: { type: "string", pattern: "^x" } } });
  assert.equal(c.patternsDropped, 2);
  assert.deepEqual(c.schema.properties, { pattern: { type: "string" }, q: { type: "string" } }, "an argument that happens to be named 'pattern' is kept");
});

test("every scoped step kind tells the model what the step is for", () => {
  for (const kind of Object.keys(STEP_TOOLS)) assert.ok(STEP_CONTRACTS[kind]?.length > 20, kind);
  // The contract that fixed the real-model baseline loop: record, do not fix, the fix step comes later.
  assert.match(stepContract("baseline"), /do not fix anything here/i);
  assert.match(stepContract("verify"), /do not change files/i);
  assert.equal(stepContract("custom"), null);
  assert.match(TOOL_SCOPE_NOTE, /only the tools listed/i);
});
