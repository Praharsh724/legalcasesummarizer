-- ============================================================================
-- LegalAssist – Initial Supabase PostgreSQL Schema
-- File: database/supabase/001_initial_schema.sql
-- Target: Supabase PostgreSQL 17.x with pgvector (vector v0.8.2 verified)
-- Mode: Preparation & Review Only (Execute via Supabase SQL Editor)
-- ============================================================================

-- 1. Extensions
-- pgvector is already installed on Supabase (v0.8.2); IF NOT EXISTS keeps this idempotent.
CREATE EXTENSION IF NOT EXISTS vector;

-- 2. Enum Types & Helper Functions
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'JobStatus') THEN
    CREATE TYPE "JobStatus" AS ENUM ('QUEUED', 'PROCESSING', 'COMPLETED', 'FAILED');
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'EmbeddingStatus') THEN
    CREATE TYPE "EmbeddingStatus" AS ENUM ('PENDING', 'READY', 'FAILED');
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = CURRENT_TIMESTAMP;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- 3. Tables (Ordered by Foreign Key Dependencies)

-- 3.1 Users (Mapped from Firebase Authentication UID)
CREATE TABLE IF NOT EXISTS public.users (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  firebase_uid TEXT NOT NULL,
  email        TEXT NOT NULL,
  display_name TEXT,
  created_at   TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at   TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT users_firebase_uid_key UNIQUE (firebase_uid),
  CONSTRAINT users_email_key UNIQUE (email)
);

-- 3.2 Documents (Uploaded legal case files stored in Firebase Storage)
CREATE TABLE IF NOT EXISTS public.documents (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        UUID NOT NULL,
  file_name      TEXT NOT NULL,
  mime_type      TEXT NOT NULL,
  byte_size      INTEGER NOT NULL,
  sha256_hash    TEXT NOT NULL,
  storage_path   TEXT NOT NULL,
  page_count     INTEGER,
  extracted_text TEXT,
  created_at     TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at     TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT documents_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES public.users(id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT documents_byte_size_check CHECK (byte_size >= 0),
  CONSTRAINT documents_page_count_check CHECK (page_count IS NULL OR page_count >= 0)
);

CREATE INDEX IF NOT EXISTS documents_user_id_created_at_idx
  ON public.documents (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS documents_sha256_hash_idx
  ON public.documents (sha256_hash);

-- 3.3 Summarization Jobs (Async AI processing state)
CREATE TABLE IF NOT EXISTS public.summarization_jobs (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           UUID NOT NULL,
  document_id       UUID,
  status            "JobStatus" NOT NULL DEFAULT 'QUEUED',
  ai_provider       TEXT NOT NULL,
  model_name        TEXT NOT NULL,
  target_word_count INTEGER,
  error_message     TEXT,
  started_at        TIMESTAMPTZ(3),
  completed_at      TIMESTAMPTZ(3),
  created_at        TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at        TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT summarization_jobs_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES public.users(id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT summarization_jobs_document_id_fkey
    FOREIGN KEY (document_id) REFERENCES public.documents(id)
    ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT summarization_jobs_target_word_count_check
    CHECK (target_word_count IS NULL OR target_word_count > 0)
);

CREATE INDEX IF NOT EXISTS summarization_jobs_user_id_created_at_idx
  ON public.summarization_jobs (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS summarization_jobs_status_idx
  ON public.summarization_jobs (status);

-- 3.4 Summaries (Structured IRAC legal summaries + legacy Firestore migration ID)
CREATE TABLE IF NOT EXISTS public.summaries (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             UUID NOT NULL,
  document_id         UUID,
  job_id              UUID,
  legacy_firestore_id TEXT,
  facts               TEXT NOT NULL,
  issues              TEXT NOT NULL,
  law                 TEXT NOT NULL,
  analysis            TEXT NOT NULL,
  conclusion          TEXT NOT NULL,
  created_at          TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at          TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT summaries_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES public.users(id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT summaries_document_id_fkey
    FOREIGN KEY (document_id) REFERENCES public.documents(id)
    ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT summaries_job_id_fkey
    FOREIGN KEY (job_id) REFERENCES public.summarization_jobs(id)
    ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT summaries_job_id_key UNIQUE (job_id),
  CONSTRAINT summaries_legacy_firestore_id_key UNIQUE (legacy_firestore_id)
);

CREATE INDEX IF NOT EXISTS summaries_user_id_created_at_idx
  ON public.summaries (user_id, created_at DESC);

-- 3.5 Document Chunks (RAG-ready with pgvector 768-d for googleai/gemini-embedding-001 via MRL)
CREATE TABLE IF NOT EXISTS public.document_chunks (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id          UUID NOT NULL,
  user_id              UUID NOT NULL,
  chunk_index          INTEGER NOT NULL,
  page_number          INTEGER,
  content              TEXT NOT NULL,
  token_count          INTEGER,
  metadata             JSONB,
  embedding            vector(768),
  embedding_model      TEXT DEFAULT 'googleai/gemini-embedding-001',
  embedding_dimensions INTEGER DEFAULT 768,
  embedding_status     "EmbeddingStatus" NOT NULL DEFAULT 'PENDING',
  created_at           TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT document_chunks_document_id_fkey
    FOREIGN KEY (document_id) REFERENCES public.documents(id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT document_chunks_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES public.users(id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT document_chunks_document_id_chunk_index_key
    UNIQUE (document_id, chunk_index),
  CONSTRAINT document_chunks_chunk_index_check CHECK (chunk_index >= 0),
  CONSTRAINT document_chunks_page_number_check CHECK (page_number IS NULL OR page_number > 0)
);

CREATE INDEX IF NOT EXISTS document_chunks_user_id_idx
  ON public.document_chunks (user_id);

CREATE INDEX IF NOT EXISTS document_chunks_embedding_status_idx
  ON public.document_chunks (embedding_status);

CREATE INDEX IF NOT EXISTS document_chunks_embedding_hnsw_idx
  ON public.document_chunks USING hnsw (embedding vector_cosine_ops);

-- 3.6 Usage Events (Token & cache-hit metering for quota enforcement)
CREATE TABLE IF NOT EXISTS public.usage_events (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    UUID NOT NULL,
  provider   TEXT NOT NULL,
  model_name TEXT NOT NULL,
  tokens_in  INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  cache_hit  BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT usage_events_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES public.users(id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT usage_events_tokens_check CHECK (tokens_in >= 0 AND tokens_out >= 0)
);

CREATE INDEX IF NOT EXISTS usage_events_user_id_created_at_idx
  ON public.usage_events (user_id, created_at DESC);

-- 4. Automatic updated_at Triggers
DROP TRIGGER IF EXISTS trg_users_set_updated_at ON public.users;
CREATE TRIGGER trg_users_set_updated_at
  BEFORE UPDATE ON public.users
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_documents_set_updated_at ON public.documents;
CREATE TRIGGER trg_documents_set_updated_at
  BEFORE UPDATE ON public.documents
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_summarization_jobs_set_updated_at ON public.summarization_jobs;
CREATE TRIGGER trg_summarization_jobs_set_updated_at
  BEFORE UPDATE ON public.summarization_jobs
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_summaries_set_updated_at ON public.summaries;
CREATE TRIGGER trg_summaries_set_updated_at
  BEFORE UPDATE ON public.summaries
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
