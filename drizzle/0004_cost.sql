-- Accumulated model cost for an execution, in USD. NULL means unknown (no price configured), never zero by default.
ALTER TABLE "executions" ADD COLUMN IF NOT EXISTS "cost_usd" double precision;
