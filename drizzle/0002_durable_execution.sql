-- Release 1/2: explicit state machine, durable job queue, pause control, execution ownership.

-- The old "PENDING" state is now "CREATED".
UPDATE "executions" SET "status" = 'CREATED' WHERE "status" = 'PENDING';
--> statement-breakpoint
ALTER TABLE "executions" ALTER COLUMN "status" SET DEFAULT 'CREATED';
--> statement-breakpoint
ALTER TABLE "executions" ADD COLUMN IF NOT EXISTS "control" text;
--> statement-breakpoint
ALTER TABLE "executions" ADD COLUMN IF NOT EXISTS "owner" text;
--> statement-breakpoint
ALTER TABLE "executions" ADD COLUMN IF NOT EXISTS "vault" jsonb;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "state_transitions" (
	"id" serial PRIMARY KEY NOT NULL,
	"execution_id" text NOT NULL,
	"from_state" text NOT NULL,
	"to_state" text NOT NULL,
	"reason" text NOT NULL DEFAULT '',
	"actor" text NOT NULL DEFAULT 'harness',
	"at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "state_transitions_exec_idx" ON "state_transitions" ("execution_id", "id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "jobs" (
	"id" text PRIMARY KEY NOT NULL,
	"execution_id" text NOT NULL,
	"kind" text NOT NULL DEFAULT 'run',
	"status" text NOT NULL DEFAULT 'queued',
	"idempotency_key" text NOT NULL,
	"attempts" integer NOT NULL DEFAULT 0,
	"max_attempts" integer NOT NULL DEFAULT 3,
	"lease_owner" text,
	"lease_expires_at" timestamp,
	"heartbeat_at" timestamp,
	"run_after" timestamp DEFAULT now() NOT NULL,
	"last_error" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"finished_at" timestamp
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "jobs_idempotency_key_uq" ON "jobs" ("idempotency_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "jobs_claim_idx" ON "jobs" ("status", "run_after");
--> statement-breakpoint
-- At most one live (queued or leased) job per execution: duplicate delivery cannot run an execution twice.
CREATE UNIQUE INDEX IF NOT EXISTS "jobs_one_live_per_execution_uq" ON "jobs" ("execution_id") WHERE "status" IN ('queued', 'leased');
--> statement-breakpoint
-- Event chains must stay linear even with several workers: (execution_id, seq) is unique.
CREATE UNIQUE INDEX IF NOT EXISTS "events_exec_seq_uq" ON "events" ("execution_id", "seq");
