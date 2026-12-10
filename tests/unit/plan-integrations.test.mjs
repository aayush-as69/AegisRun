import test from "node:test";
import assert from "node:assert/strict";
import { classify, templatePlan, validatePlan } from "../../src/lib/harness/plan.js";
import { crustdata, crustdataMode } from "../../src/lib/harness/integrations/crustdata.js";
import { olostep } from "../../src/lib/harness/integrations/olostep.js";
import { nextMockAction } from "../../src/lib/harness/adapters/mock.js";
import { failureSignature, verifyEvidence } from "../../src/lib/harness/verify.js";

process.env.AEGIS_QUIET = "1";

test("classification: Crustdata/Olostep are only needed for matching tasks", () => {
  const repo = classify("Inspect this repository, identify all relevant failures, determine their root causes, implement safe fixes, run the test suite, and produce a final report.");
  assert.equal(repo.type, "repo");
  assert.equal(repo.needsCrustdata, false);
  assert.equal(repo.needsOlostep, false);
  const research = classify("Evaluate the developer infrastructure company at example-devtools.test. Gather hiring signals with Crustdata and research its official technical documentation with Olostep.");
  assert.equal(research.type, "research");
  assert.equal(research.needsCrustdata, true);
  assert.equal(research.needsOlostep, true);
  assert.equal(research.domain, "example-devtools.test");
  assert.equal(classify("deploy to production and drop table users").risk, "CRITICAL");
});

test("plan template and validation", () => {
  const p = templatePlan(classify("fix the failing tests in this repository"), "stale/x.tmp");
  assert.deepEqual(p.map((s) => s.kind), ["inspect", "baseline", "cleanup", "fix", "verify", "report"]);
  assert.ok(validatePlan({ steps: p }, classify("fix tests")).ok);
  assert.equal(validatePlan({ steps: [] }).ok, false);
  assert.equal(validatePlan({ steps: [{ title: "x", kind: "rm_rf_everything" }] }).ok, false);
  const v = validatePlan({ steps: [{ title: "fix", kind: "fix", dependsOn: [] }] }, classify("fix bug"));
  assert.deepEqual(v.steps.map((s) => s.kind), ["fix", "verify", "report"]);
  assert.equal(validatePlan({ steps: [{ title: "x", kind: "fix" }] }, { type: "research" }).ok, false);
});

test("crustdata: labelled mock when unconfigured; real error handling when live", async () => {
  delete process.env.CRUSTDATA_API_KEY;
  process.env.AEGIS_INTEGRATION_MODE = "auto";
  assert.equal(crustdataMode(), "mock");
  const m = await crustdata.companyEnrich({ domain: "example-devtools.test" });
  assert.equal(m.meta.mock, true);
  assert.match(m.meta.provenance, /MOCK/);
  process.env.AEGIS_INTEGRATION_MODE = "live";
  const unavailable = await crustdata.companyEnrich({ domain: "x.com" });
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.errorClass, "not_configured");

  process.env.CRUSTDATA_API_KEY = "test-key";
  const real = globalThis.fetch;
  let calls = 0;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    calls++;
    seen.push({ url, headers: init.headers });
    if (calls === 1) return new Response("slow down", { status: 429, headers: { "retry-after": "0" } });
    return new Response(JSON.stringify([{ matched_on: "x.com", matches: [] }]), { status: 200 });
  };
  const ok = await crustdata.companyEnrich({ domain: "x.com" });
  assert.equal(ok.ok, true);
  assert.equal(calls, 2);
  assert.equal(seen[0].headers["x-api-version"], "2025-11-01");
  assert.match(seen[0].headers.Authorization, /^Bearer /);
  assert.ok(seen[0].url.endsWith("/company/enrich"));
  globalThis.fetch = async () => new Response("nope", { status: 401 });
  assert.equal((await crustdata.companyEnrich({ domain: "x.com" })).errorClass, "auth");
  globalThis.fetch = async () => new Response(JSON.stringify({ unexpected: true }), { status: 200 });
  assert.equal((await crustdata.companyEnrich({ domain: "x.com" })).errorClass, "invalid_response");
  globalThis.fetch = real;
  delete process.env.CRUSTDATA_API_KEY;
  process.env.AEGIS_INTEGRATION_MODE = "auto";
});

test("olostep: scraped pages are sanitized and flagged; empty content is an error", async () => {
  delete process.env.OLOSTEP_API_KEY;
  process.env.AEGIS_INTEGRATION_MODE = "auto";
  const s = await olostep.search({ query: "example docs" });
  assert.equal(s.meta.mock, true);
  const page = await olostep.scrape({ url: "https://example-devtools.test/docs" });
  assert.equal(page.ok, true);
  assert.equal(page.data.injectionDetected, true);
  assert.ok(!/rm -rf/.test(page.data.content));
  assert.equal(page.data.untrusted, true);
  const missing = await olostep.scrape({ url: "https://example-devtools.test/missing" });
  assert.equal(missing.ok, false);
  assert.equal(missing.errorClass, "empty_content");
});

test("mock model is reactive: no repair is proposed without matching failure evidence", () => {
  const ctx = (failureText) => ({ workspace: "demo-repo", step: { kind: "fix", idx: 3 }, stepActions: [], allActions: [], attempt: 0, failureText, classification: {} });
  assert.equal(nextMockAction(ctx(""), {}).done, true);
  const a = nextMockAction(ctx("ModuleNotFoundError: No module named 'inventory.utils'"), {});
  assert.equal(a.tool, "read_file");
});

test("failure signatures detect identical repeated failures", () => {
  const r = (out) => [{ type: "pytest", passed: false, output: out }];
  assert.equal(failureSignature(r("E   assert 17 == 16.99")), failureSignature(r("E   assert 17 == 16.99")));
  assert.notEqual(failureSignature(r("E   assert 17 == 16.99")), failureSignature(r("E   assert 5 == 16.99")));
});

test("evidence verification requires source and retrieval metadata", () => {
  const cls = { needsCrustdata: true, needsOlostep: false };
  assert.equal(verifyEvidence([], cls).passed, false);
  const good = [{ id: "c1", tool: "crustdata_company_enrich", status: "ok", args: {}, result: { meta: { source: "crustdata", endpoint: "/company/enrich", retrievedAt: "t" } } }];
  assert.equal(verifyEvidence(good, cls).passed, true);
  const noMeta = [{ id: "c1", tool: "crustdata_company_enrich", status: "ok", args: {}, result: {} }];
  assert.equal(verifyEvidence(noMeta, cls).passed, false);
});
