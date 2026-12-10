import test from "node:test";
import assert from "node:assert/strict";
import { acceptanceGate, latestRound } from "../../src/lib/harness/acceptance.js";

const T = (s) => new Date(Date.UTC(2026, 0, 1, 0, 0, s));
const v = (type, passed, attempt, s, extra = {}) => ({ type, passed, exitCode: passed ? 0 : 1, attempt, stepId: "x_s3", createdAt: T(s), ...extra });

test("no verification evidence -> not accepted", () => {
  const g = acceptanceGate({ verifications: [], toolCalls: [] });
  assert.equal(g.ok, false);
  assert.match(g.reasons[0], /no verification was executed/);
});

test("baseline-only evidence is not acceptance", () => {
  const g = acceptanceGate({ verifications: [v("pytest", true, 0, 1)] });
  assert.equal(g.ok, false);
});

test("latest round decides; earlier failures do not matter", () => {
  const vs = [v("pytest", false, 1, 10), v("pytest", true, 2, 20), v("protected_integrity", true, 2, 20)];
  assert.equal(latestRound(vs).length, 2);
  assert.equal(acceptanceGate({ verifications: vs, requireIntegrity: true }).ok, true);
});

test("a failing validator in the latest round blocks completion", () => {
  const g = acceptanceGate({ verifications: [v("pytest", true, 1, 10), v("lint", false, 1, 10)] });
  assert.equal(g.ok, false);
  assert.match(g.reasons.join(), /lint/);
});

test("integrity check is mandatory when a vault exists", () => {
  const g = acceptanceGate({ verifications: [v("pytest", true, 1, 10)], requireIntegrity: true });
  assert.equal(g.ok, false);
  assert.match(g.reasons.join(), /protected acceptance files/);
});

test("changes after the verification round invalidate it", () => {
  const vs = [v("pytest", true, 1, 10)];
  const calls = [{ tool: "edit_file", status: "ok", createdAt: T(30) }];
  const g = acceptanceGate({ verifications: vs, toolCalls: calls });
  assert.equal(g.ok, false);
  assert.match(g.reasons.join(), /changed after verification/);
  // blocked or failed calls do not change the workspace
  assert.equal(acceptanceGate({ verifications: vs, toolCalls: [{ tool: "edit_file", status: "blocked", createdAt: T(30) }] }).ok, true);
});

test("contract-required validators must have run", () => {
  const g = acceptanceGate({ verifications: [v("lint", true, 1, 10)], requiredTypes: ["pytest"] });
  assert.equal(g.ok, false);
  assert.match(g.reasons.join(), /requires 'pytest'/);
});

test("a validator with no exit code is not a pass", () => {
  const g = acceptanceGate({ verifications: [v("pytest", true, 1, 10, { exitCode: null })] });
  assert.equal(g.ok, false);
});

test("structural checks alone cannot complete an execution", () => {
  const g = acceptanceGate({ verifications: [v("protected_integrity", true, 1, 10), v("git_diff", true, 1, 10), v("config", true, 1, 10)] });
  assert.equal(g.ok, false);
  assert.match(g.reasons.join(), /no functional check ran/);
  assert.equal(acceptanceGate({ verifications: [v("git_diff", true, 1, 10), v("npm_test", true, 1, 10)] }).ok, true);
  assert.equal(acceptanceGate({ verifications: [v("evidence", true, 1, 10)] }).ok, true, "research evidence validation is functional");
});
