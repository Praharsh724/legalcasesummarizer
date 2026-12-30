import crypto from "crypto";
import {
  AI_CONFIG,
  getDefaultChatModel,
} from "@/lib/ai/config/ai-config";
import { validateDocumentBuffer } from "@/lib/documents/validation";
import type {
  DocumentRecord,
  DocumentRepository,
  SummarizationJobRecord,
  SummarizationJobRepository,
} from "@/lib/repositories/types";
import { type DocumentStorageAdapter } from "@/lib/storage/types";
import { buildSupabaseDocumentStoragePath } from "@/lib/storage/supabase-storage";

export interface IngestDocumentParams {
  userId: string;
  buffer: Buffer;
  fileName: string;
  declaredMimeType?: string;
  targetWordCount?: number;
}

export interface IngestDocumentResult {
  document: DocumentRecord;
  job: SummarizationJobRecord | null;
  deduplicated: boolean;
}

export interface DocumentIngestionDeps {
  documentRepository: DocumentRepository;
  jobRepository: SummarizationJobRepository;
  storage: DocumentStorageAdapter;
  runInTransaction?: <T>(
    fn: (repos: {
      documentRepository: DocumentRepository;
      jobRepository: SummarizationJobRepository;
    }) => Promise<T>
  ) => Promise<T>;
}

/**
 * Orchestrates secure legal PDF ingestion:
 * 1. Validates magic bytes, extension, MIME, size, and computes SHA-256.
 * 2. Performs idempotent deduplication by (sha256Hash, userId).
 * 3. Uploads original file to user-scoped private Firebase Storage.
 * 4. Persists Document + initial QUEUED SummarizationJob atomically.
 * 5. Compensates by deleting the Storage object if DB persistence fails.
 */
export class DocumentIngestionService {
  constructor(private readonly deps: DocumentIngestionDeps) {}

  async ingestPdf(params: IngestDocumentParams): Promise<IngestDocumentResult> {
    const validated = validateDocumentBuffer({
      buffer: params.buffer,
      fileName: params.fileName,
      declaredMimeType: params.declaredMimeType,
      allowedTypes: ["pdf"],
    });

    // Idempotent duplicate check scoped strictly to the authenticated user
    const existing = await this.deps.documentRepository.findByHashForUser(
      validated.sha256Hash,
      params.userId
    );
    if (existing) {
      const existingJob = await this.deps.jobRepository.findLatestByDocumentForUser(
        existing.id,
        params.userId
      );
      return {
        document: existing,
        job: existingJob,
        deduplicated: true,
      };
    }

    const documentId = crypto.randomUUID();
    const storagePath = buildSupabaseDocumentStoragePath({
      userId: params.userId,
      documentId,
      fileName: validated.fileName,
    });

    await this.deps.storage.uploadPrivateBuffer({
      storagePath,
      buffer: validated.buffer,
      mimeType: validated.mimeType,
    });

    try {
      const persist = async (repos: {
        documentRepository: DocumentRepository;
        jobRepository: SummarizationJobRepository;
      }) => {
        const document = await repos.documentRepository.create({
          id: documentId,
          userId: params.userId,
          fileName: validated.fileName,
          mimeType: validated.mimeType,
          byteSize: validated.byteSize,
          sha256Hash: validated.sha256Hash,
          storagePath,
        });

        const job = await repos.jobRepository.create({
          userId: params.userId,
          documentId: document.id,
          aiProvider: AI_CONFIG.defaultProvider,
          modelName: getDefaultChatModel(AI_CONFIG.defaultProvider),
          targetWordCount: params.targetWordCount ?? null,
        });

        return { document, job };
      };

      const { document, job } = this.deps.runInTransaction
        ? await this.deps.runInTransaction(persist)
        : await persist({
            documentRepository: this.deps.documentRepository,
            jobRepository: this.deps.jobRepository,
          });

      return {
        document,
        job,
        deduplicated: false,
      };
    } catch (error) {
      // Compensate: remove uploaded file from Storage so no orphan remains
      try {
        await this.deps.storage.deleteObject(storagePath);
      } catch (cleanupError) {
        console.error("[DocumentIngestion] Storage compensation cleanup failed:", {
          documentId,
          userId: params.userId,
          error: cleanupError instanceof Error ? cleanupError.message : "unknown",
        });
      }
      throw error;
    }
  }
}
