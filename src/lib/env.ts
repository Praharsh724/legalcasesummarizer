/**
 * Centralized environment variable validation for Supabase Auth, PostgreSQL,
 * and server-side AI credentials.
 */

export interface SupabaseAuthConfig {
  url: string;
  anonKey: string;
}

/**
 * Reads and validates public Supabase Auth configuration.
 * Static `process.env.NEXT_PUBLIC_*` references are required so Next.js
 * inlines them into client bundles at build time.
 */
export function getSupabaseAuthConfig(): SupabaseAuthConfig {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  const missing: string[] = [];
  if (!url || url.trim() === "") missing.push("NEXT_PUBLIC_SUPABASE_URL");
  if (!anonKey || anonKey.trim() === "") missing.push("NEXT_PUBLIC_SUPABASE_ANON_KEY");

  if (missing.length > 0) {
    throw new Error(
      `Missing required Supabase Auth environment variable(s): ${missing.join(", ")}. ` +
        `Copy .env.example to .env.local and configure your Supabase project URL and anon key.`
    );
  }

  return { url: url!, anonKey: anonKey! };
}

export function isSupabaseAuthConfigured(): boolean {
  return Boolean(
    process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() &&
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim()
  );
}

/**
 * Validates that the server-side Groq API key is configured.
 */
export function getGroqApiKey(): string {
  if (typeof window !== "undefined") {
    throw new Error("GROQ_API_KEY must only be accessed on the server.");
  }

  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey || apiKey.trim() === "") {
    throw new Error(
      "Missing required server environment variable: GROQ_API_KEY. " +
        "Set GROQ_API_KEY in .env.local (local) or your hosting secret manager (production)."
    );
  }

  return apiKey;
}

export function isGroqConfigured(): boolean {
  return Boolean(process.env.GROQ_API_KEY?.trim());
}

/**
 * Validates that server-side PostgreSQL connection strings are configured.
 */
export function getDatabaseUrl(): string {
  if (typeof window !== "undefined") {
    throw new Error("DATABASE_URL must only be accessed on the server.");
  }

  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl || databaseUrl.trim() === "") {
    throw new Error(
      "Missing required server environment variable: DATABASE_URL. " +
        "Set DATABASE_URL (and DIRECT_URL for migrations) in .env.local or Vercel Environment Variables."
    );
  }

  return databaseUrl;
}
