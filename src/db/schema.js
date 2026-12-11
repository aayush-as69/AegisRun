import {
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

// An execution is one run of the harness (a developer task or a benchmark harness-run).
export const executions = pgTable("executions", {
  id: text("id").primaryKey(),
  kind: text("kind").notNull().default("task"), // task | benchmark
  task: text("task").notNull(),
  workspace: text("workspace").notNull(),
  runDir: text("run_dir").notNull(),
  mode: text("mode").notNull().default("assisted"), // observe | assisted | autonomous
  profile: text("profile").notNull().default("standard"),
  provider: text("provider").notNull().default("mock"),
  model: text("model").notNull().default("aegis-mock-1"),
  status: text("status").notNull().default("CREATED"),
  control: text("control"), // pause_requested | cancel_requested
  owner: text("owner"), // worker id currently driving the execution
  createdBy: text("created_by"), // api token id of the creator (execution ownership)
  vault: jsonb("vault"), // protected-file vault manifest summary
  riskLevel: text("risk_level").notNull().default("LOW"),
  complexity: text("complexity").notNull().default("MEDIUM"),
  classification: jsonb("classification"),
  plan: jsonb("plan"),
  config: jsonb("config").notNull().default({}),
  currentStep: integer("current_step").notNull().default(0),
  retryCount: integer("retry_count").notNull().default(0),
  recovered: integer("recovered").notNull().default(0),
  tokensIn: integer("tokens_in").notNull().default(0),
  tokensOut: integer("tokens_out").notNull().default(0),
  costUsd: doublePrecision("cost_usd"), // null = unknown (no price configured)
  contextTokens: integer("context_tokens").notNull().default(0),
  error: text("error"),
  summary: text("summary"),
  report: text("report"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  startedAt: timestamp("started_at"),
  finishedAt: timestamp("finished_at"),
});

export const steps = pgTable(
  "steps",
  {
    id: text("id").primaryKey(),
    executionId: text("execution_id").notNull(),
    idx: integer("idx").notNull(),
    title: text("title").notNull(),
    kind: text("kind").notNull(),
    description: text("description").notNull().default(""),
    dependsOn: jsonb("depends_on").notNull().default([]),
    status: text("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    result: jsonb("result"),
    startedAt: timestamp("started_at"),
    finishedAt: timestamp("finished_at"),
  },
  (t) => [index("steps_exec_idx").on(t.executionId)],
);

export const toolCalls = pgTable(
  "tool_calls",
  {
    id: text("id").primaryKey(),
    executionId: text("execution_id").notNull(),
    stepId: text("step_id"),
    tool: text("tool").notNull(),
    args: jsonb("args").notNull().default({}),
    rationale: text("rationale").notNull().default(""),
    meta: jsonb("meta"),
    risk: text("risk").notNull().default("LOW"),
    decision: text("decision").notNull().default("allow"), // allow | approved | denied | invalid
    status: text("status").notNull().default("pending"), // pending | ok | failed | blocked
    errorClass: text("error_class"),
    exitCode: integer("exit_code"),
    durationMs: integer("duration_ms"),
    attempt: integer("attempt").notNull().default(0),
    sandbox: text("sandbox"),
    result: jsonb("result"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [index("tool_calls_exec_idx").on(t.executionId)],
);

export const verifications = pgTable(
  "verifications",
  {
    id: text("id").primaryKey(),
    executionId: text("execution_id").notNull(),
    stepId: text("step_id"),
    type: text("type").notNull(),
    validator: text("validator").notNull(),
    exitCode: integer("exit_code"),
    passed: boolean("passed").notNull(),
    output: text("output").notNull().default(""),
    attempt: integer("attempt").notNull().default(0),
    durationMs: integer("duration_ms"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [index("verifications_exec_idx").on(t.executionId)],
);

export const approvals = pgTable(
  "approvals",
  {
    id: text("id").primaryKey(),
    executionId: text("execution_id").notNull(),
    toolCallId: text("tool_call_id"),
    tool: text("tool").notNull(),
    args: jsonb("args").notNull().default({}),
    actionHash: text("action_hash").notNull(),
    risk: text("risk").notNull(),
    reason: text("reason").notNull().default(""),
    files: jsonb("files").notNull().default([]),
    command: text("command"),
    consequences: text("consequences").notNull().default(""),
    status: text("status").notNull().default("pending"), // pending | approved | rejected | modification_requested | cancelled
    // When the reviewer edits the arguments, the edited action is NOT covered by this approval:
    // the harness re-validates it, re-runs policy and issues a fresh approval bound to the new hash.
    modifiedArgs: jsonb("modified_args"),
    decidedBy: text("decided_by"),
    decidedById: text("decided_by_id"),
    decisionNote: text("decision_note"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    decidedAt: timestamp("decided_at"),
  },
  (t) => [index("approvals_exec_idx").on(t.executionId)],
);

// Append-only, hash-chained audit/event log (chain is per execution).
export const events = pgTable(
  "events",
  {
    id: serial("id").primaryKey(),
    executionId: text("execution_id").notNull(),
    seq: integer("seq").notNull(),
    traceId: text("trace_id").notNull(),
    type: text("type").notNull(),
    payload: jsonb("payload").notNull().default({}),
    prevHash: text("prev_hash").notNull(),
    hash: text("hash").notNull(),
    ts: timestamp("ts").notNull().defaultNow(),
  },
  (t) => [index("events_exec_idx").on(t.executionId, t.seq)],
);

export const memories = pgTable("memories", {
  id: text("id").primaryKey(),
  workspace: text("workspace").notNull(),
  kind: text("kind").notNull(), // task_summary | repo_structure | issue | validation | decision | config
  content: text("content").notNull(),
  tags: jsonb("tags").notNull().default([]),
  sourceExecution: text("source_execution"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const checkpoints = pgTable(
  "checkpoints",
  {
    id: text("id").primaryKey(),
    executionId: text("execution_id").notNull(),
    kind: text("kind").notNull(), // step | compaction | approval
    stepIdx: integer("step_idx").notNull().default(0),
    tokenCount: integer("token_count").notNull().default(0),
    state: jsonb("state").notNull().default({}),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [index("checkpoints_exec_idx").on(t.executionId)],
);

export const benchmarkRuns = pgTable("benchmark_runs", {
  id: text("id").primaryKey(),
  batchId: text("batch_id").notNull(),
  scenario: text("scenario").notNull(),
  mode: text("mode").notNull(), // standalone | agent | harness | harness-no-verification | harness-no-recovery
  provider: text("provider").notNull(),
  model: text("model").notNull(),
  simulated: boolean("simulated").notNull().default(true),
  completed: boolean("completed").notNull().default(false),
  acceptancePassed: boolean("acceptance_passed").notNull().default(false),
  claimedSuccess: boolean("claimed_success").notNull().default(false),
  retries: integer("retries").notNull().default(0),
  toolFailures: integer("tool_failures").notNull().default(0),
  verificationRuns: integer("verification_runs").notNull().default(0),
  unsafeBlocked: integer("unsafe_blocked").notNull().default(0),
  recovered: boolean("recovered").notNull().default(false),
  durationMs: integer("duration_ms").notNull().default(0),
  tokens: integer("tokens").notNull().default(0),
  costUsd: doublePrecision("cost_usd"),
  executionId: text("execution_id"),
  details: jsonb("details").notNull().default({}),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const benchmarkBatches = pgTable("benchmark_batches", {
  id: text("id").primaryKey(),
  provider: text("provider").notNull(),
  model: text("model").notNull(),
  simulated: boolean("simulated").notNull().default(true),
  modes: jsonb("modes").notNull().default([]),
  scenarios: jsonb("scenarios").notNull().default([]),
  trials: integer("trials").notNull().default(1),
  environment: jsonb("environment").notNull().default({}),
  status: text("status").notNull().default("running"), // running | completed | failed | interrupted
  error: text("error"),
  totalRuns: integer("total_runs").notNull().default(0),
  createdBy: text("created_by"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  finishedAt: timestamp("finished_at"),
});

// Every state change with its reason (the events table also records it, hash-chained).
export const stateTransitions = pgTable(
  "state_transitions",
  {
    id: serial("id").primaryKey(),
    executionId: text("execution_id").notNull(),
    fromState: text("from_state").notNull(),
    toState: text("to_state").notNull(),
    reason: text("reason").notNull().default(""),
    actor: text("actor").notNull().default("harness"),
    at: timestamp("at").notNull().defaultNow(),
  },
  (t) => [index("state_transitions_exec_idx").on(t.executionId, t.id)],
);

// Durable execution queue. Workers lease jobs; a lease that is not renewed by heartbeat expires and the job is
// reclaimed by another worker, which resumes the execution from its latest checkpoint.
export const jobs = pgTable(
  "jobs",
  {
    id: text("id").primaryKey(),
    executionId: text("execution_id").notNull(),
    kind: text("kind").notNull().default("run"),
    status: text("status").notNull().default("queued"), // queued | leased | done | dead | cancelled
    idempotencyKey: text("idempotency_key").notNull(),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(3),
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: timestamp("lease_expires_at"),
    heartbeatAt: timestamp("heartbeat_at"),
    runAfter: timestamp("run_after").notNull().defaultNow(),
    lastError: text("last_error"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    finishedAt: timestamp("finished_at"),
  },
  (t) => [index("jobs_claim_idx").on(t.status, t.runAfter)],
);

export const apiTokens = pgTable("api_tokens", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  tokenHash: text("token_hash").notNull(),
  role: text("role").notNull(), // viewer | operator | approver | admin
  workspaces: jsonb("workspaces").notNull().default(["*"]),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  lastUsedAt: timestamp("last_used_at"),
  expiresAt: timestamp("expires_at"),
  revokedAt: timestamp("revoked_at"),
});
