-- ============================================================================
-- LegalAssist – Supabase Privilege Hardening Script
-- File: database/supabase/003_privilege_hardening.sql
-- Purpose:
--   1. Revoke all table & sequence privileges in `public` from `anon`,
--      `authenticated`, and `PUBLIC` (blocking PostgREST Data API access).
--   2. Prevent future tables/sequences from inheriting `anon`/`authenticated`
--      grants via ALTER DEFAULT PRIVILEGES.
--   3. Verify `postgres` (the server-side Prisma role) retains full access.
-- Mode: Preparation & Review Only (Execute in Supabase SQL Editor on approval)
-- ============================================================================

-- 1. Revoke table privileges on all 6 application tables
REVOKE ALL ON TABLE public.users FROM anon, authenticated, PUBLIC;
REVOKE ALL ON TABLE public.documents FROM anon, authenticated, PUBLIC;
REVOKE ALL ON TABLE public.summarization_jobs FROM anon, authenticated, PUBLIC;
REVOKE ALL ON TABLE public.summaries FROM anon, authenticated, PUBLIC;
REVOKE ALL ON TABLE public.document_chunks FROM anon, authenticated, PUBLIC;
REVOKE ALL ON TABLE public.usage_events FROM anon, authenticated, PUBLIC;

-- 2. Revoke sequence privileges in `public`
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated, PUBLIC;

-- 3. Prevent future objects from being granted to client-facing roles
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE ALL ON TABLES FROM anon, authenticated;

ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE ALL ON SEQUENCES FROM anon, authenticated;

-- 4. Ensure server-side Prisma role (`postgres`) retains required permissions
GRANT USAGE ON SCHEMA public TO postgres;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO postgres;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO postgres;
