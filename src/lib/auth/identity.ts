import type { UserRecord, UserRepository } from "@/lib/repositories/types";

export interface SupabaseIdentity {
  id: string;
  email?: string | null;
  displayName?: string | null;
}

/**
 * Maps a verified Supabase Auth UUID (`auth.users.id`) to the internal
 * PostgreSQL `public.users` record. Creates the record on first login using
 * the Supabase Auth UUID as the canonical `id` and `supabaseAuthId`.
 */
export async function resolveOrCreateUserBySupabaseId(
  identity: SupabaseIdentity,
  userRepository: UserRepository
): Promise<UserRecord> {
  if (!identity.id || identity.id.trim() === "") {
    throw new Error("Supabase Auth user ID is required.");
  }

  const email =
    identity.email && identity.email.trim() !== ""
      ? identity.email
      : `${identity.id}@supabase.local`;

  return userRepository.upsertBySupabaseAuthId({
    supabaseAuthId: identity.id,
    email,
    displayName: identity.displayName ?? null,
  });
}
