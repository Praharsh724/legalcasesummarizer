-- ============================================================================
-- LegalAssist – Phase 2.5 Supabase Auth RLS Policies
-- File: database/supabase/004_supabase_auth_rls.sql
-- Purpose:
--   Define owner-scoped RLS policies using auth.uid() for Supabase Auth.
--   Note: Prisma's `postgres` role has BYPASSRLS, so explicit application-level
--   user_id filtering in Prisma repositories remains mandatory.
-- Mode: Preparation & Review Only (Do not execute without explicit approval)
-- ============================================================================

-- 1. Ensure RLS is enabled on all 6 tables
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.summarization_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.summaries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.document_chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.usage_events ENABLE ROW LEVEL SECURITY;

-- 2. Users table: user can read/update only their own profile
DROP POLICY IF EXISTS users_select_own ON public.users;
CREATE POLICY users_select_own ON public.users
  FOR SELECT TO authenticated
  USING (auth.uid() = id OR auth.uid() = supabase_auth_id);

DROP POLICY IF EXISTS users_update_own ON public.users;
CREATE POLICY users_update_own ON public.users
  FOR UPDATE TO authenticated
  USING (auth.uid() = id OR auth.uid() = supabase_auth_id)
  WITH CHECK (auth.uid() = id OR auth.uid() = supabase_auth_id);

-- 3. Documents table: owner-only CRUD
DROP POLICY IF EXISTS documents_owner_all ON public.documents;
CREATE POLICY documents_owner_all ON public.documents
  FOR ALL TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

-- 4. Summarization jobs: owner-only CRUD
DROP POLICY IF EXISTS summarization_jobs_owner_all ON public.summarization_jobs;
CREATE POLICY summarization_jobs_owner_all ON public.summarization_jobs
  FOR ALL TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

-- 5. Summaries: owner-only CRUD
DROP POLICY IF EXISTS summaries_owner_all ON public.summaries;
CREATE POLICY summaries_owner_all ON public.summaries
  FOR ALL TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

-- 6. Document chunks: owner-only CRUD
DROP POLICY IF EXISTS document_chunks_owner_all ON public.document_chunks;
CREATE POLICY document_chunks_owner_all ON public.document_chunks
  FOR ALL TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

-- 7. Usage events: owner-only SELECT
DROP POLICY IF EXISTS usage_events_select_own ON public.usage_events;
CREATE POLICY usage_events_select_own ON public.usage_events
  FOR SELECT TO authenticated
  USING (auth.uid() = user_id);
