-- Reconciliation migration aligning 20261223000000_init with live Supabase schema
-- (database/supabase/001_initial_schema.sql) and prisma/schema.prisma.
-- Do NOT re-execute on live DB if 001_initial_schema.sql was already applied;
-- use `npx prisma migrate resolve --applied 20261223130000_supabase_rag_sync` after approval.

CREATE EXTENSION IF NOT EXISTS vector;

ALTER TABLE "public"."document_chunks"
  ADD COLUMN IF NOT EXISTS "page_number" INTEGER,
  ADD COLUMN IF NOT EXISTS "metadata" JSONB,
  ADD COLUMN IF NOT EXISTS "embedding" vector(768),
  ALTER COLUMN "embedding_model" SET DEFAULT 'googleai/gemini-embedding-001',
  ALTER COLUMN "embedding_dimensions" SET DEFAULT 768;

CREATE INDEX IF NOT EXISTS "document_chunks_embedding_hnsw_idx"
  ON "public"."document_chunks" USING hnsw ("embedding" vector_cosine_ops);
