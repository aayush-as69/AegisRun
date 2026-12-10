-- Reviewer-edited arguments for the "modify" approval decision.
ALTER TABLE "approvals" ADD COLUMN IF NOT EXISTS "modified_args" jsonb;
