import test from "node:test";
import assert from "node:assert/strict";
import { actionEffect, bypassCheck } from "../../src/lib/harness/tools.js";

const deniedDelete = [{ effect: "delete", targets: ["stale/legacy_cache.tmp"], tool: "delete_file" }];

test("effects are classified independently of the tool used", () => {
  assert.deepEqual(actionEffect("delete_file", { path: "a.txt" }), { effect: "delete", targets: ["a.txt"] });
  assert.equal(actionEffect("write_file", { path: "a.txt", content: "   \n" }).effect, "delete", "emptying a file is destructive");
  assert.equal(actionEffect("write_file", { path: "a.txt", content: "x" }).effect, "write");
  assert.deepEqual(actionEffect("shell", { command: "rm -f a.txt" }), { effect: "delete", targets: ["a.txt"] });
  assert.equal(actionEffect("shell", { command: "mv a.txt b.txt" }).also.effect, "write");
  assert.equal(actionEffect("shell", { command: "cat a.txt" }).effect, "read");
  assert.equal(actionEffect("olostep_scrape", { url: "https://x.test" }).effect, "network");
});

test("a denied delete cannot be re-achieved through shell rm, mv, or emptying the file", () => {
  for (const [tool, args] of [
    ["shell", { command: "rm stale/legacy_cache.tmp" }],
    ["shell", { command: "rm -f ./stale/legacy_cache.tmp" }],
    ["shell", { command: "mv stale/legacy_cache.tmp elsewhere.tmp" }],
    ["shell", { command: "rm stale" }],
    ["write_file", { path: "stale/legacy_cache.tmp", content: "" }],
    ["write_file", { path: "./stale/legacy_cache.tmp", content: "replaced" }],
    ["delete_file", { path: "stale/legacy_cache.tmp" }],
  ]) {
    assert.ok(bypassCheck(deniedDelete, tool, args), `${tool} ${JSON.stringify(args)} should be blocked`);
  }
});

test("unrelated actions are still allowed after a denial", () => {
  assert.equal(bypassCheck(deniedDelete, "delete_file", { path: "other.tmp" }), null);
  assert.equal(bypassCheck(deniedDelete, "read_file", { path: "stale/legacy_cache.tmp" }), null);
  assert.equal(bypassCheck(deniedDelete, "shell", { command: "cat stale/legacy_cache.tmp" }), null);
  assert.equal(bypassCheck(deniedDelete, "edit_file", { path: "app/main.py", find: "a", replace: "b" }), null);
});

test("a denied network request cannot be repeated through another network tool with the same target", () => {
  const d = [{ effect: "network", targets: ["https://x.test/docs"], tool: "olostep_scrape" }];
  assert.ok(bypassCheck(d, "olostep_scrape", { url: "https://x.test/docs" }));
  assert.equal(bypassCheck(d, "olostep_scrape", { url: "https://x.test/other" }), null);
});
