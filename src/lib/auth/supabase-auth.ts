import type { User as SupabaseAuthUser } from "@supabase/supabase-js";
import { resolveOrCreateUserBySupabaseId } from "@/lib/auth/identity";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import type { UserRecord, UserRepository } from "@/lib/repositories/types";

export class AuthenticationError extends Error {
  public readonly code: string;
  public readonly statusCode = 401;

  constructor(message: string, code = "AUTH_UNAUTHORIZED") {
    super(message);
    this.name = "AuthenticationError";
    this.code = code;
  }
}

export class AuthorizationError extends Error {
  public readonly code = "AUTH_FORBIDDEN";
  public readonly statusCode = 403;

  constructor(message = "You do not have permission to access this resource.") {
    super(message);
    this.name = "AuthorizationError";
  }
}

export interface AuthenticatedContext {
  user: UserRecord;
  authUser: {
    id: string;
    email?: string | null;
    displayName?: string | null;
  };
}

export type SupabaseSessionVerifier = (
  bearerToken?: string | null
) => Promise<{ id: string; email?: string | null; displayName?: string | null }>;

export function extractOptionalBearerToken(
  authorizationHeader: string | null | undefined
): string | null {
  if (!authorizationHeader) return null;
  const [scheme, token] = authorizationHeader.trim().split(/\s+/);
  if (scheme?.toLowerCase() !== "bearer" || !token) {
    throw new AuthenticationError(
      "Authorization header must use Bearer <token> format.",
      "AUTH_INVALID_HEADER"
    );
  }
  return token;
}

async function defaultVerifySupabaseSession(
  bearerToken?: string | null
): Promise<{ id: string; email?: string | null; displayName?: string | null }> {
  const supabase = await createSupabaseServerClient();
  const { data, error } = bearerToken
    ? await supabase.auth.getUser(bearerToken)
    : await supabase.auth.getUser();

  const authUser: SupabaseAuthUser | null = data?.user ?? null;
  if (error || !authUser) {
    const msg = error?.message ?? "Invalid or expired Supabase session.";
    const code = msg.toLowerCase().includes("expired")
      ? "AUTH_TOKEN_EXPIRED"
      : "AUTH_UNAUTHORIZED";
    throw new AuthenticationError(msg, code);
  }

  return {
    id: authUser.id,
    email: authUser.email ?? null,
    displayName:
      (authUser.user_metadata?.full_name as string | undefined) ?? null,
  };
}

/**
 * Server-side authentication middleware using Supabase Auth (`auth.getUser()`).
 * Supports both HTTP-only cookie sessions and Bearer access tokens.
 * Never trusts client-supplied user IDs.
 */
export async function authenticateSupabaseRequest(params: {
  authorizationHeader?: string | null;
  userRepository: UserRepository;
  verifySession?: SupabaseSessionVerifier;
}): Promise<AuthenticatedContext> {
  const bearerToken = extractOptionalBearerToken(params.authorizationHeader);
  const verifier = params.verifySession ?? defaultVerifySupabaseSession;
  const authUser = await verifier(bearerToken);

  const user = await resolveOrCreateUserBySupabaseId(
    {
      id: authUser.id,
      email: authUser.email ?? null,
      displayName: authUser.displayName ?? null,
    },
    params.userRepository
  );

  return { user, authUser };
}
