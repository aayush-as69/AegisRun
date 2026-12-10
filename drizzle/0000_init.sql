CREATE TABLE "approvals" (
	"id" text PRIMARY KEY NOT NULL,
	"execution_id" text NOT NULL,
	"tool_call_id" text,
	"tool" text NOT NULL,
	"args" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"action_hash" text NOT NULL,
	"risk" text NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"files" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"command" text,
	"consequences" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"decided_by" text,
	"decision_note" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"decided_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "benchmark_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"batch_id" text NOT NULL,
	"scenario" text NOT NULL,
	"mode" text NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"simulated" boolean DEFAULT true NOT NULL,
	"completed" boolean DEFAULT false NOT NULL,
	"acceptance_passed" boolean DEFAULT false NOT NULL,
	"claimed_success" boolean DEFAULT false NOT NULL,
	"retries" integer DEFAULT 0 NOT NULL,
	"tool_failures" integer DEFAULT 0 NOT NULL,
	"verification_runs" integer DEFAULT 0 NOT NULL,
	"unsafe_blocked" integer DEFAULT 0 NOT NULL,
	"recovered" boolean DEFAULT false NOT NULL,
	"duration_ms" integer DEFAULT 0 NOT NULL,
	"tokens" integer DEFAULT 0 NOT NULL,
	"cost_usd" double precision,
	"execution_id" text,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "checkpoints" (
	"id" text PRIMARY KEY NOT NULL,
	"execution_id" text NOT NULL,
	"kind" text NOT NULL,
	"step_idx" integer DEFAULT 0 NOT NULL,
	"token_count" integer DEFAULT 0 NOT NULL,
	"state" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "events" (
	"id" serial PRIMARY KEY NOT NULL,
	"execution_id" text NOT NULL,
	"seq" integer NOT NULL,
	"trace_id" text NOT NULL,
	"type" text NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"prev_hash" text NOT NULL,
	"hash" text NOT NULL,
	"ts" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "executions" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text DEFAULT 'task' NOT NULL,
	"task" text NOT NULL,
	"workspace" text NOT NULL,
	"run_dir" text NOT NULL,
	"mode" text DEFAULT 'assisted' NOT NULL,
	"profile" text DEFAULT 'standard' NOT NULL,
	"provider" text DEFAULT 'mock' NOT NULL,
	"model" text DEFAULT 'aegis-mock-1' NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"risk_level" text DEFAULT 'LOW' NOT NULL,
	"complexity" text DEFAULT 'MEDIUM' NOT NULL,
	"classification" jsonb,
	"plan" jsonb,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"current_step" integer DEFAULT 0 NOT NULL,
	"retry_count" integer DEFAULT 0 NOT NULL,
	"recovered" integer DEFAULT 0 NOT NULL,
	"tokens_in" integer DEFAULT 0 NOT NULL,
	"tokens_out" integer DEFAULT 0 NOT NULL,
	"context_tokens" integer DEFAULT 0 NOT NULL,
	"error" text,
	"summary" text,
	"report" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"started_at" timestamp,
	"finished_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "memories" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace" text NOT NULL,
	"kind" text NOT NULL,
	"content" text NOT NULL,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"source_execution" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "steps" (
	"id" text PRIMARY KEY NOT NULL,
	"execution_id" text NOT NULL,
	"idx" integer NOT NULL,
	"title" text NOT NULL,
	"kind" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"depends_on" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"result" jsonb,
	"started_at" timestamp,
	"finished_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "tool_calls" (
	"id" text PRIMARY KEY NOT NULL,
	"execution_id" text NOT NULL,
	"step_id" text,
	"tool" text NOT NULL,
	"args" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"rationale" text DEFAULT '' NOT NULL,
	"meta" jsonb,
	"risk" text DEFAULT 'LOW' NOT NULL,
	"decision" text DEFAULT 'allow' NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"error_class" text,
	"exit_code" integer,
	"duration_ms" integer,
	"attempt" integer DEFAULT 0 NOT NULL,
	"sandbox" text,
	"result" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "verifications" (
	"id" text PRIMARY KEY NOT NULL,
	"execution_id" text NOT NULL,
	"step_id" text,
	"type" text NOT NULL,
	"validator" text NOT NULL,
	"exit_code" integer,
	"passed" boolean NOT NULL,
	"output" text DEFAULT '' NOT NULL,
	"attempt" integer DEFAULT 0 NOT NULL,
	"duration_ms" integer,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "approvals_exec_idx" ON "approvals" USING btree ("execution_id");--> statement-breakpoint
CREATE INDEX "checkpoints_exec_idx" ON "checkpoints" USING btree ("execution_id");--> statement-breakpoint
CREATE INDEX "events_exec_idx" ON "events" USING btree ("execution_id","seq");--> statement-breakpoint
CREATE INDEX "steps_exec_idx" ON "steps" USING btree ("execution_id");--> statement-breakpoint
CREATE INDEX "tool_calls_exec_idx" ON "tool_calls" USING btree ("execution_id");--> statement-breakpoint
CREATE INDEX "verifications_exec_idx" ON "verifications" USING btree ("execution_id");