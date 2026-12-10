import test from "node:test";
import assert from "node:assert/strict";
import { STATES, TERMINAL, TRANSITIONS, canTransition, assertTransition, IllegalTransition, normalizeState, pathBetween } from "../../src/lib/harness/state-machine.js";

test("every state from the spec exists and the table only names known states", () => {
  for (const s of ["CREATED", "QUEUED", "PLANNING", "VALIDATING_PLAN", "RUNNING", "WAITING_FOR_APPROVAL", "VERIFYING", "DIAGNOSING", "RECOVERING", "RETRYING", "CHECKPOINTING", "PAUSED", "RESUMING", "COMPLETED", "FAILED", "CANCELLED", "BUDGET_EXCEEDED"]) {
    assert.ok(STATES.includes(s), s);
  }
  for (const [from, tos] of Object.entries(TRANSITIONS)) {
    assert.ok(STATES.includes(from), from);
    for (const t of tos) assert.ok(STATES.includes(t), `${from} -> ${t}`);
  }
});

test("terminal states have no exits", () => {
  for (const s of TERMINAL) {
    assert.deepEqual([...TRANSITIONS[s]], [], s);
    for (const t of STATES) assert.equal(canTransition(s, t), false, `${s} -> ${t}`);
  }
});

test("COMPLETED is reachable only from VERIFYING", () => {
  for (const s of STATES) assert.equal(canTransition(s, "COMPLETED"), s === "VERIFYING", s);
});

test("every non-terminal state can fail, be cancelled, and reach COMPLETED only through VERIFYING", () => {
  for (const s of STATES.filter((x) => !TERMINAL.has(x))) {
    assert.ok(canTransition(s, "FAILED"), `${s} -> FAILED`);
    assert.ok(canTransition(s, "CANCELLED"), `${s} -> CANCELLED`);
    const p = pathBetween(s, "COMPLETED");
    assert.ok(p, `${s} cannot reach COMPLETED`);
    assert.equal(p[p.length - 2], "VERIFYING");
  }
});

test("illegal transitions throw IllegalTransition", () => {
  assert.throws(() => assertTransition("CREATED", "COMPLETED"), IllegalTransition);
  assert.throws(() => assertTransition("RUNNING", "COMPLETED"), /illegal state transition RUNNING -> COMPLETED/);
  assert.throws(() => assertTransition("PAUSED", "RUNNING"), IllegalTransition, "PAUSED must go through RESUMING");
  assert.throws(() => assertTransition("COMPLETED", "RUNNING"), IllegalTransition);
  assert.throws(() => assertTransition("RUNNING", "NOT_A_STATE"), IllegalTransition);
});

test("crash recovery: active states may re-enter through RESUMING; PAUSED only via explicit resume", () => {
  for (const s of ["QUEUED", "PLANNING", "RUNNING", "WAITING_FOR_APPROVAL", "VERIFYING", "DIAGNOSING", "RECOVERING", "RETRYING", "CHECKPOINTING"]) assert.ok(canTransition(s, "RESUMING"), s);
  assert.ok(canTransition("PAUSED", "RESUMING"));
  assert.ok(!canTransition("PAUSED", "RUNNING"));
  assert.ok(canTransition("RESUMING", "RUNNING"));
});

test("legacy PENDING rows are treated as CREATED", () => {
  assert.equal(normalizeState("PENDING"), "CREATED");
  assert.ok(canTransition("PENDING", "QUEUED"));
});

test("recovery cycle is legal end to end", () => {
  const cycle = ["RUNNING", "VERIFYING", "DIAGNOSING", "RECOVERING", "RETRYING", "RUNNING", "VERIFYING", "COMPLETED"];
  for (let i = 1; i < cycle.length; i++) assertTransition(cycle[i - 1], cycle[i]);
});
