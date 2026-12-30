-- ============================================================================
-- LegalAssist – Supabase Row Level Security & Privilege Hardening
-- File: database/supabase/002_security_policies.sql
-- Architecture:
--   - Authentication is handled by Firebase Auth (NOT Supabase Auth).
--   - Database access is strictly server-side via Prisma (postgres role).
--   - Therefore, Supabase PostgREST roles (anon, authenticated) must have
--     ZERO access to public tables. Enabling RLS with no permissive policies
--     for anon/authenticated enforces default-deny on the Data API while
--     preserving server-side Prisma access.
-- Mode: Preparation & Review Only (Execute after 001_initial_schema.sql)
-- ============================================================================

-- 1. Enable Row Level Security on all application tables
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.summarization_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.summaries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.document_chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.usage_events ENABLE ROW LEVEL SECURITY;

-- 2. Revoke direct table privileges from Supabase client-facing roles
REVOKE ALL ON TABLE public.users FROM anon, authenticated;
REVOKE ALL ON TABLE public.documents FROM anon, authenticated;
REVOKE ALL ON TABLE public.summarization_jobs FROM anon, authenticated;
REVOKE ALL ON TABLE public.summaries FROM anon, authenticated;
REVOKE ALL ON TABLE public.document_chunks FROM anon, authenticated;
REVOKE ALL ON TABLE public.usage_events FROM anon, authenticated;

-- 3. No permissive policies are created for `anon` or `authenticated`.
--    Firebase JWTs are NOT Supabase Auth JWTs; all client-originated requests
--    must go through authenticated Next.js Server Actions / API Route Handlers
--    that verify Firebase ID tokens via Firebase Admin SDK and scope Prisma
--    queries by the resolved `users.id`.
