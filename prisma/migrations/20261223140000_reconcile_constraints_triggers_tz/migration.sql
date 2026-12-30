-- Reconciliation migration aligning 20261223000000_init + 20261223130000_supabase_rag_sync
-- with live Supabase schema (database/supabase/001_initial_schema.sql).
-- Baseline with `npx prisma migrate resolve --applied 20261223140000_reconcile_constraints_triggers_tz`
-- after explicit approval.

-- 1. UUID defaults
ALTER TABLE "public"."users" ALTER COLUMN "id" SET DEFAULT gen_random_uuid();
ALTER TABLE "public"."documents" ALTER COLUMN "id" SET DEFAULT gen_random_uuid();
ALTER TABLE "public"."summarization_jobs" ALTER COLUMN "id" SET DEFAULT gen_random_uuid();
ALTER TABLE "public"."summaries" ALTER COLUMN "id" SET DEFAULT gen_random_uuid();
ALTER TABLE "public"."document_chunks" ALTER COLUMN "id" SET DEFAULT gen_random_uuid();
ALTER TABLE "public"."usage_events" ALTER COLUMN "id" SET DEFAULT gen_random_uuid();

-- 2. TIMESTAMPTZ(3) & updated_at defaults
ALTER TABLE "public"."users"
  ALTER COLUMN "created_at" TYPE TIMESTAMPTZ(3),
  ALTER COLUMN "updated_at" TYPE TIMESTAMPTZ(3),
  ALTER COLUMN "updated_at" SET DEFAULT CURRENT_TIMESTAMP;

ALTER TABLE "public"."documents"
  ALTER COLUMN "created_at" TYPE TIMESTAMPTZ(3),
  ALTER COLUMN "updated_at" TYPE TIMESTAMPTZ(3),
  ALTER COLUMN "updated_at" SET DEFAULT CURRENT_TIMESTAMP;

ALTER TABLE "public"."summarization_jobs"
  ALTER COLUMN "started_at" TYPE TIMESTAMPTZ(3),
  ALTER COLUMN "completed_at" TYPE TIMESTAMPTZ(3),
  ALTER COLUMN "created_at" TYPE TIMESTAMPTZ(3),
  ALTER COLUMN "updated_at" TYPE TIMESTAMPTZ(3),
  ALTER COLUMN "updated_at" SET DEFAULT CURRENT_TIMESTAMP;

ALTER TABLE "public"."summaries"
  ALTER COLUMN "created_at" TYPE TIMESTAMPTZ(3),
  ALTER COLUMN "updated_at" TYPE TIMESTAMPTZ(3),
  ALTER COLUMN "updated_at" SET DEFAULT CURRENT_TIMESTAMP;

ALTER TABLE "public"."document_chunks"
  ALTER COLUMN "created_at" TYPE TIMESTAMPTZ(3);

ALTER TABLE "public"."usage_events"
  ALTER COLUMN "created_at" TYPE TIMESTAMPTZ(3);

-- 3. CHECK constraints
ALTER TABLE "public"."documents"
  ADD CONSTRAINT "documents_byte_size_check" CHECK (byte_size >= 0),
  ADD CONSTRAINT "documents_page_count_check" CHECK (page_count IS NULL OR page_count >= 0);

ALTER TABLE "public"."summarization_jobs"
  ADD CONSTRAINT "summarization_jobs_target_word_count_check" CHECK (target_word_count IS NULL OR target_word_count > 0);

ALTER TABLE "public"."document_chunks"
  ADD CONSTRAINT "document_chunks_chunk_index_check" CHECK (chunk_index >= 0),
  ADD CONSTRAINT "document_chunks_page_number_check" CHECK (page_number IS NULL OR page_number > 0);

ALTER TABLE "public"."usage_events"
  ADD CONSTRAINT "usage_events_tokens_check" CHECK (tokens_in >= 0 AND tokens_out >= 0);

-- 4. updated_at trigger function & triggers
CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = CURRENT_TIMESTAMP;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_users_set_updated_at
  BEFORE UPDATE ON public.users
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TRIGGER trg_documents_set_updated_at
  BEFORE UPDATE ON public.documents
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TRIGGER trg_summarization_jobs_set_updated_at
  BEFORE UPDATE ON public.summarization_jobs
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TRIGGER trg_summaries_set_updated_at
  BEFORE UPDATE ON public.summaries
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
