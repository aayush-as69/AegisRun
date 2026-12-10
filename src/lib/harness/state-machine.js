// Execution state machine. Pure module: no I/O, so every rule here is unit-tested directly.
//
// The orchestrator persists every transition (with a reason and actor) through transition() in
// orchestrator.js, which calls assertTransition() first. Anything not listed below is illegal.

export const STATES = [
  "CREATED",
  "QUEUED",
  "PLANNING",
  "VALIDATING_PLAN",
  "RUNNING",
  "WAITING_FOR_APPROVAL",
  "VERIFYING",
  "DIAGNOSING",
  "RECOVERING",
  "RETRYING",
  "CHECKPOINTING",
  "PAUSED",
  "RESUMING",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
  "BUDGET_EXCEEDED",
];

export const TERMINAL = new Set(["COMPLETED", "FAILED", "CANCELLED", "BUDGET_EXCEEDED"]);

// States in which a worker is (or should be) actively driving the execution.
export const ACTIVE = new Set(["QUEUED", "PLANNING", "VALIDATING_PLAN", "RUNNING", "WAITING_FOR_APPROVAL", "VERIFYING", "DIAGNOSING", "RECOVERING", "RETRYING", "CHECKPOINTING", "RESUMING"]);

// Rows written before this state machine existed used PENDING for "created, not started".
export const LEGACY_ALIASES = { PENDING: "CREATED" };
export const normalizeState = (s) => LEGACY_ALIASES[s] || s;

const T = {
  CREATED: ["QUEUED", "PLANNING"],
  QUEUED: ["PLANNING", "RESUMING"],
  PLANNING: ["VALIDATING_PLAN", "BUDGET_EXCEEDED"],
  VALIDATING_PLAN: ["RUNNING", "PLANNING"],
  RUNNING: ["WAITING_FOR_APPROVAL", "VERIFYING", "DIAGNOSING", "CHECKPOINTING", "PAUSED", "BUDGET_EXCEEDED"],
  WAITING_FOR_APPROVAL: ["RUNNING", "PAUSED"],
  // COMPLETED is reachable from VERIFYING only: nothing else may declare success.
  VERIFYING: ["COMPLETED", "DIAGNOSING", "RUNNING"],
  DIAGNOSING: ["RECOVERING", "BUDGET_EXCEEDED"],
  RECOVERING: ["RETRYING", "RUNNING"],
  RETRYING: ["RUNNING"],
  CHECKPOINTING: ["RUNNING", "PAUSED", "VERIFYING"],
  PAUSED: ["RESUMING"],
  RESUMING: ["RUNNING", "PLANNING", "VERIFYING"],
};

// Edges every non-terminal state has:
//  - FAILED / CANCELLED: an execution can always be stopped.
//  - RESUMING: crash recovery. A worker that picks up an execution whose previous owner died must be able to
//    re-enter it from whatever state was last persisted. Excluding PAUSED (only an explicit resume leaves PAUSED,
//    and that edge is already listed) and RESUMING itself.
for (const s of STATES) {
  if (TERMINAL.has(s)) continue;
  T[s] = [...new Set([...(T[s] || []), "FAILED", "CANCELLED", ...(s === "PAUSED" || s === "RESUMING" ? [] : ["RESUMING"])])];
}
for (const s of TERMINAL) T[s] = [];

export const TRANSITIONS = Object.freeze(Object.fromEntries(Object.entries(T).map(([k, v]) => [k, Object.freeze([...v])])));

export class IllegalTransition extends Error {
  constructor(from, to) {
    super(`illegal state transition ${from} -> ${to}`);
    this.code = "illegal_transition";
    this.from = from;
    this.to = to;
  }
}

export function canTransition(from, to) {
  const f = normalizeState(from);
  if (!STATES.includes(to)) return false;
  return (TRANSITIONS[f] || []).includes(to);
}

export function assertTransition(from, to) {
  if (!canTransition(from, to)) throw new IllegalTransition(normalizeState(from), to);
}

/** Shortest legal path between two states (BFS). Used by tests and by tooling that explains how to reach a state. */
export function pathBetween(from, to) {
  const start = normalizeState(from);
  const prev = new Map([[start, null]]);
  const q = [start];
  while (q.length) {
    const s = q.shift();
    if (s === to) {
      const out = [];
      for (let c = s; c; c = prev.get(c)) out.unshift(c);
      return out;
    }
    for (const n of TRANSITIONS[s] || []) if (!prev.has(n)) (prev.set(n, s), q.push(n));
  }
  return null;
}
