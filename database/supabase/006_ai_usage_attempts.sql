-- ============================================================================
-- LegalAssist – Phase 6.3A.2 Durable AI Usage Attempts Table
-- File: database/supabase/006_ai_usage_attempts.sql
-- Purpose:
--   Additive, non-destructive table for persisting every Groq/AI HTTP attempt
--   (including retries, failures, timeouts, and missing-token responses).
--   Preserves public.usage_events and all existing tables untouched.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.ai_usage_attempts (
  id               UUID           PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id       UUID           NOT NULL,
  operation_id     UUID           NOT NULL,
  user_id          UUID           NULL,
  document_id      UUID           NULL,
  processing_stage TEXT           NOT NULL,
  provider         TEXT           NOT NULL,
  model_name       TEXT           NOT NULL,
  attempt_number   INTEGER        NOT NULL,
  http_status      INTEGER        NULL,
  tokens_in        INTEGER        NULL,
  tokens_out       INTEGER        NULL,
  token_source     TEXT           NOT NULL,
  duration_ms      INTEGER        NOT NULL,
  success          BOOLEAN        NOT NULL,
  error_category   TEXT           NULL,
  created_at       TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT ai_usage_attempts_request_id_key
    UNIQUE (request_id),

  CONSTRAINT ai_usage_attempts_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES public.users (id) ON DELETE SET NULL,

  CONSTRAINT ai_usage_attempts_document_id_fkey
    FOREIGN KEY (document_id) REFERENCES public.documents (id) ON DELETE SET NULL,

  CONSTRAINT ai_usage_attempts_attempt_number_check
    CHECK (attempt_number >= 1),

  CONSTRAINT ai_usage_attempts_http_status_check
    CHECK (http_status IS NULL OR (http_status >= 100 AND http_status < 600)),

  CONSTRAINT ai_usage_attempts_tokens_in_check
    CHECK (tokens_in IS NULL OR tokens_in >= 0),

  CONSTRAINT ai_usage_attempts_tokens_out_check
    CHECK (tokens_out IS NULL OR tokens_out >= 0),

  CONSTRAINT ai_usage_attempts_token_source_check
    CHECK (token_source IN ('provider', 'missing')),

  CONSTRAINT ai_usage_attempts_duration_ms_check
    CHECK (duration_ms >= 0)
);

CREATE INDEX IF NOT EXISTS ai_usage_attempts_operation_id_idx
  ON public.ai_usage_attempts (operation_id, attempt_number);

CREATE INDEX IF NOT EXISTS ai_usage_attempts_user_created_idx
  ON public.ai_usage_attempts (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS ai_usage_attempts_document_created_idx
  ON public.ai_usage_attempts (document_id, created_at DESC);

CREATE INDEX IF NOT EXISTS ai_usage_attempts_stage_created_idx
  ON public.ai_usage_attempts (processing_stage, created_at DESC);

CREATE INDEX IF NOT EXISTS ai_usage_attempts_provider_model_created_idx
  ON public.ai_usage_attempts (provider, model_name, created_at DESC);

-- Enable RLS and restrict privileges
ALTER TABLE public.ai_usage_attempts ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.ai_usage_attempts FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.ai_usage_attempts TO authenticated;

DROP POLICY IF EXISTS ai_usage_attempts_select_own ON public.ai_usage_attempts;
CREATE POLICY ai_usage_attempts_select_own ON public.ai_usage_attempts
  FOR SELECT TO authenticated
  USING (
    user_id IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.users u
      WHERE u.id = ai_usage_attempts.user_id
        AND (u.id = auth.uid() OR u.supabase_auth_id = auth.uid())
    )
  );
