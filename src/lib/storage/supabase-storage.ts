import { createClient } from "@supabase/supabase-js";
import { isSupabaseAuthConfigured } from "@/lib/env";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import {
  StorageError,
  type DocumentStorageAdapter,
} from "@/lib/storage/types";

export const SUPABASE_LEGAL_DOCUMENTS_BUCKET = "legal-documents";

/**
 * Builds a user-scoped object path inside the private `legal-documents` bucket:
 * `{user_id}/documents/{document_id}/{file_name}`
 */
export function buildSupabaseDocumentStoragePath(params: {
  userId: string;
  documentId: string;
  fileName: string;
}): string {
  const safeName = params.fileName.replace(/[^\w.\-()]+/g, "_");
  return `${params.userId}/documents/${params.documentId}/${safeName}`;
}

export function isSupabaseStorageConfigured(): boolean {
  return isSupabaseAuthConfigured();
}

async function getAuthenticatedStorageClient(bearerToken?: string | null) {
  if (!isSupabaseStorageConfigured()) {
    throw new StorageError(
      "Supabase Storage is not configured. Set NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY.",
      "STORAGE_NOT_CONFIGURED",
      503
    );
  }

  if (bearerToken) {
    return createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
      {
        global: {
          headers: { Authorization: `Bearer ${bearerToken}` },
        },
        auth: { persistSession: false, autoRefreshToken: false },
      }
    );
  }

  return createSupabaseServerClient();
}

async function withTimeoutAndRetry<T>(
  operation: () => Promise<T>,
  timeoutMs = 30_000,
  maxRetries = 1
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new StorageError("Storage operation timed out.", "STORAGE_TIMEOUT", 504)
            ),
          timeoutMs
        );
      });
      return await Promise.race([operation(), timeoutPromise]);
    } catch (err) {
      lastErr = err;
      if (
        err instanceof StorageError &&
        (err.statusCode === 503 || err.statusCode === 401 || err.statusCode === 403)
      ) {
        throw err;
      }
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  if (lastErr instanceof StorageError) throw lastErr;
  throw new StorageError("Supabase Storage operation failed.", "STORAGE_ERROR", 502);
}

/**
 * Creates a DocumentStorageAdapter using the authenticated Supabase SSR/JWT client
 * so Supabase Storage RLS policies (`storage.objects`) are enforced per request.
 */
export function createSupabaseDocumentStorageAdapter(
  bearerToken?: string | null
): DocumentStorageAdapter {
  return {
    isConfigured: isSupabaseStorageConfigured,

    async uploadPrivateBuffer({ storagePath, buffer, mimeType }) {
      const client = await getAuthenticatedStorageClient(bearerToken);
      await withTimeoutAndRetry(async () => {
        const { error } = await client.storage
          .from(SUPABASE_LEGAL_DOCUMENTS_BUCKET)
          .upload(storagePath, buffer, {
            contentType: mimeType,
            cacheControl: "3600",
            upsert: false,
          });
        if (error) {
          const status = (error as { statusCode?: string | number }).statusCode;
          if (status === 401 || status === "401" || status === 403 || status === "403") {
            throw new StorageError(error.message, "STORAGE_FORBIDDEN", Number(status));
          }
          throw new StorageError(error.message, "STORAGE_UPLOAD_FAILED", 502);
        }
      });
    },

    async downloadPrivateBuffer(storagePath) {
      const client = await getAuthenticatedStorageClient(bearerToken);
      return withTimeoutAndRetry(async () => {
        const { data, error } = await client.storage
          .from(SUPABASE_LEGAL_DOCUMENTS_BUCKET)
          .download(storagePath);
        if (error || !data) {
          const status = (error as { statusCode?: string | number } | null)?.statusCode;
          if (status === 401 || status === "401" || status === 403 || status === "403") {
            throw new StorageError(
              error?.message ?? "Forbidden storage download.",
              "STORAGE_FORBIDDEN",
              Number(status)
            );
          }
          throw new StorageError(
            error?.message ?? "Failed to download document from Supabase Storage.",
            "STORAGE_DOWNLOAD_FAILED",
            502
          );
        }
        const arrayBuffer = await data.arrayBuffer();
        return Buffer.from(arrayBuffer);
      });
    },

    async getSignedDownloadUrl({ storagePath, expiresInSeconds = 300 }) {
      const client = await getAuthenticatedStorageClient(bearerToken);
      const ttlSeconds = Math.max(30, Math.min(expiresInSeconds, 900));
      return withTimeoutAndRetry(async () => {
        const { data, error } = await client.storage
          .from(SUPABASE_LEGAL_DOCUMENTS_BUCKET)
          .createSignedUrl(storagePath, ttlSeconds);
        if (error || !data?.signedUrl) {
          throw new StorageError(
            error?.message ?? "Failed to create signed download URL.",
            "STORAGE_SIGNED_URL_FAILED",
            502
          );
        }
        return data.signedUrl;
      });
    },

    async deleteObject(storagePath) {
      const client = await getAuthenticatedStorageClient(bearerToken);
      await withTimeoutAndRetry(async () => {
        const { error } = await client.storage
          .from(SUPABASE_LEGAL_DOCUMENTS_BUCKET)
          .remove([storagePath]);
        if (error) {
          throw new StorageError(error.message, "STORAGE_DELETE_FAILED", 502);
        }
      });
    },
  };
}

export const supabaseDocumentStorage: DocumentStorageAdapter =
  createSupabaseDocumentStorageAdapter();
