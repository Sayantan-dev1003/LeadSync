-- Add persisted Gemini usage summaries to import audit and staging records.
ALTER TABLE "imports"
  ADD COLUMN IF NOT EXISTS "aiUsage" JSONB;

ALTER TABLE "pending_imports"
  ADD COLUMN IF NOT EXISTS "aiUsage" JSONB;
