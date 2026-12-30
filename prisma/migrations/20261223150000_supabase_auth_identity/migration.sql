-- Phase 2.5: Add canonical Supabase Auth UUID mapping to public.users
-- Non-destructive: preserves existing public.users.id, foreign keys, and legacy firebase_uid rows.
-- Apply only upon explicit approval.

ALTER TABLE "public"."users"
  ADD COLUMN IF NOT EXISTS "supabase_auth_id" UUID,
  ALTER COLUMN "firebase_uid" DROP NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "users_supabase_auth_id_key"
  ON "public"."users" ("supabase_auth_id");
