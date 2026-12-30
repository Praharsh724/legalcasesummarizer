import { createBrowserClient } from "@supabase/ssr";
import { getSupabaseAuthConfig } from "@/lib/env";

export function createSupabaseBrowserClient() {
  const { url, anonKey } = getSupabaseAuthConfig();
  return createBrowserClient(url, anonKey);
}
