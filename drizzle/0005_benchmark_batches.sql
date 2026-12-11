-- One row per benchmark batch: what was asked for, the environment it ran in, and how it ended. Run rows stay in
-- benchmark_runs; this makes a batch reproducible and lets an interrupted batch be told apart from a finished one.
CREATE TABLE IF NOT EXISTS "benchmark_batches" (
  "id" text PRIMARY KEY,
  "provider" text NOT NULL,
  "model" text NOT NULL,
  "simulated" boolean NOT NULL DEFAULT true,
  "modes" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "scenarios" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "trials" integer NOT NULL DEFAULT 1,
  "environment" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "status" text NOT NULL DEFAULT 'running',
  "error" text,
  "total_runs" integer NOT NULL DEFAULT 0,
  "created_by" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "finished_at" timestamp
);
CREATE INDEX IF NOT EXISTS "benchmark_runs_batch_idx" ON "benchmark_runs" ("batch_id");
