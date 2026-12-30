import { NextRequest, NextResponse } from "next/server";
import { AIProviderError } from "@/lib/ai/utils/provider-error";
import {
  AuthenticationError,
  authenticateSupabaseRequest,
  extractOptionalBearerToken,
  type SupabaseSessionVerifier,
} from "@/lib/auth/supabase-auth";
import { getPrismaClient } from "@/lib/db/prisma";
import { DocumentValidationError } from "@/lib/documents/validation";
import { PrismaDocumentChunkRepository } from "@/lib/repositories/document-chunk.repository";
import { PrismaDocumentRepository } from "@/lib/repositories/document.repository";
import { PrismaSummarizationJobRepository } from "@/lib/repositories/summarization-job.repository";
import { PrismaSummaryRepository } from "@/lib/repositories/summary.repository";
import { PrismaUsageEventRepository } from "@/lib/repositories/usage-event.repository";
import { PrismaUserRepository } from "@/lib/repositories/user.repository";
import type {
  DocumentChunkRepository,
  DocumentRepository,
  SummarizationJobRepository,
  SummaryRepository,
  UserRepository,
} from "@/lib/repositories/types";
import {
  DocumentExtractionService,
  ExtractionServiceError,
} from "@/lib/services/document-extraction.service";
import {
  FilacGenerationError,
  FilacGenerationService,
} from "@/lib/services/filac-generation.service";
import {
  HybridIndexingError,
  HybridIndexingService,
} from "@/lib/services/hybrid-indexing.service";
import {
  HybridQaError,
  HybridQaService,
} from "@/lib/services/hybrid-qa.service";
import { FilacSectionKeySchema } from "@/lib/ai/schemas/filac-summary.schema";
import {
  cancelDocumentAnalysis,
  enqueueDocumentAnalysis,
  getDocumentAnalysisStatus,
} from "@/lib/jobs/durable-analysis-runner";
import {
  deriveIndependentWorkflowStatuses,
  enqueueDocumentQaIndexing,
  getDocumentQaStatus,
} from "@/lib/jobs/durable-qa-runner";
import {
  HierarchicalAnalysisError,
  HierarchicalAnalysisService,
} from "@/lib/services/hierarchical-analysis.service";
import { PdfExtractionError } from "@/lib/documents/pdf-extractor";
import { DocumentIngestionService } from "@/lib/services/document-ingestion.service";
import { QuotaExceededError, UsageService } from "@/lib/services/usage.service";
import { checkRateLimit } from "@/lib/services/rate-limiter";
import {
  StorageError,
  type DocumentStorageAdapter,
} from "@/lib/storage/types";
import { createSupabaseDocumentStorageAdapter } from "@/lib/storage/supabase-storage";

export interface DocumentsRouteDeps {
  userRepository: UserRepository;
  documentRepository: DocumentRepository;
  jobRepository: SummarizationJobRepository;
  chunkRepository?: DocumentChunkRepository;
  summaryRepository?: SummaryRepository;
  usageService?: UsageService;
  storage: DocumentStorageAdapter;
  verifySession?: SupabaseSessionVerifier;
  runInTransaction?: <T>(
    fn: (repos: {
      documentRepository: DocumentRepository;
      jobRepository: SummarizationJobRepository;
    }) => Promise<T>
  ) => Promise<T>;
}

function getDefaultDeps(authorizationHeader?: string | null): DocumentsRouteDeps {
  const prisma = getPrismaClient();
  let bearerToken: string | null = null;
  try {
    bearerToken = extractOptionalBearerToken(authorizationHeader);
  } catch {
    bearerToken = null;
  }
  return {
    userRepository: new PrismaUserRepository(prisma),
    documentRepository: new PrismaDocumentRepository(prisma),
    jobRepository: new PrismaSummarizationJobRepository(prisma),
    chunkRepository: new PrismaDocumentChunkRepository(prisma),
    summaryRepository: new PrismaSummaryRepository(prisma),
    usageService: new UsageService(new PrismaUsageEventRepository(prisma)),
    storage: createSupabaseDocumentStorageAdapter(bearerToken),
    runInTransaction: (fn) =>
      prisma.$transaction((tx) =>
        fn({
          documentRepository: new PrismaDocumentRepository(tx as never),
          jobRepository: new PrismaSummarizationJobRepository(tx as never),
        })
      ),
  };
}

export async function handleListDocuments(
  request: NextRequest,
  deps: DocumentsRouteDeps = getDefaultDeps()
) {
  try {
    const { user } = await authenticateSupabaseRequest({
      authorizationHeader: request.headers.get("authorization"),
      userRepository: deps.userRepository,
      verifySession: deps.verifySession,
    });

    const { searchParams } = new URL(request.url);
    const limitParam = Number(searchParams.get("limit") ?? "20");
    const limit = Number.isFinite(limitParam)
      ? Math.max(1, Math.min(limitParam, 100))
      : 20;
    const cursor = searchParams.get("cursor") ?? undefined;

    const docs = await deps.documentRepository.listByUser({
      userId: user.id,
      limit,
      cursor,
    });

    const persistedSummaryDocIds = new Set<string>();
    if (deps.summaryRepository) {
      const summariesPage = await deps.summaryRepository.listByUser({
        userId: user.id,
        limit: 100,
      });
      for (const s of summariesPage.items) {
        if (s.documentId) persistedSummaryDocIds.add(s.documentId);
      }
    }

    const itemsWithJob = await Promise.all(
      docs.items.map(async (doc) => {
        const latestJob = await deps.jobRepository.findLatestByDocumentForUser(
          doc.id,
          user.id
        );
        let hasSummary = persistedSummaryDocIds.has(doc.id);
        let isIndexedForQa = false;
        let filacStatus = hasSummary ? "COMPLETED" : "NOT_STARTED";
        let qaStatus = "PENDING";
        let segmentSummary: {
          totalSegments: number;
          completedSegments: number;
          failedSegments: number;
        } | null = null;
        let jobStateStatus: string | null = null;
        if (deps.chunkRepository) {
          const firstChunk = await deps.chunkRepository.listByDocumentForUser(
            doc.id,
            user.id,
            1
          );
          const meta =
            firstChunk[0]?.metadata && typeof firstChunk[0].metadata === "object"
              ? (firstChunk[0].metadata as Record<string, unknown>)
              : {};
          const filacEntries = Array.isArray(meta.phase34FilacSummaries)
            ? (meta.phase34FilacSummaries as Array<{ status?: string }>)
            : [];
          hasSummary =
            hasSummary ||
            filacEntries.some((entry) => entry?.status === "COMPLETED");
          const derived = deriveIndependentWorkflowStatuses({
            meta,
            jobStatus: latestJob?.status ?? null,
            hasSummary,
          });
          filacStatus = derived.filacStatus;
          qaStatus = derived.qaStatus;
          isIndexedForQa = qaStatus === "READY";
          const js =
            meta.phase33JobState && typeof meta.phase33JobState === "object"
              ? (meta.phase33JobState as Record<string, unknown>)
              : null;
          jobStateStatus = typeof js?.status === "string" ? js.status : null;
          if (js && typeof js.totalSegments === "number" && js.totalSegments > 0) {
            segmentSummary = {
              totalSegments: js.totalSegments,
              completedSegments:
                typeof js.completedSegments === "number" ? js.completedSegments : 0,
              failedSegments:
                typeof js.failedSegments === "number" ? js.failedSegments : 0,
            };
          }
        }
        let effectiveProcessingStatus: string = latestJob?.status ?? "UPLOADED";
        if (filacStatus === "COMPLETED") {
          effectiveProcessingStatus = "COMPLETED";
        } else if (jobStateStatus === "PAUSING") {
          effectiveProcessingStatus = "PAUSING";
        } else if (
          jobStateStatus === "PAUSED" ||
          latestJob?.errorMessage === "PAUSED_BY_USER"
        ) {
          effectiveProcessingStatus = "PAUSED";
        } else if (jobStateStatus === "RESUMING") {
          effectiveProcessingStatus = "RESUMING";
        } else if (
          filacStatus === "PROVISIONAL" ||
          filacStatus === "PARTIALLY_FAILED"
        ) {
          effectiveProcessingStatus = "PARTIALLY_COMPLETED";
        } else if (!latestJob?.status) {
          effectiveProcessingStatus = doc.extractedText ? "QUEUED" : "UPLOADED";
        }
        return {
          id: doc.id,
          fileName: doc.fileName,
          mimeType: doc.mimeType,
          byteSize: doc.byteSize,
          sha256Hash: doc.sha256Hash,
          pageCount: doc.pageCount,
          createdAt: doc.createdAt,
          updatedAt: doc.updatedAt,
          processingStatus: effectiveProcessingStatus,
          errorMessage:
            filacStatus === "COMPLETED" || effectiveProcessingStatus === "PAUSED"
              ? null
              : (latestJob?.errorMessage ?? null),
          hasSummary,
          isIndexedForQa,
          filacStatus,
          qaStatus,
          segmentSummary,
          jobId: latestJob?.id ?? null,
        };
      })
    );

    return NextResponse.json(
      { items: itemsWithJob, nextCursor: docs.nextCursor },
      { status: 200 }
    );
  } catch (error: unknown) {
    if (error instanceof AuthenticationError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: 401 }
      );
    }
    return NextResponse.json(
      { error: "Failed to list documents." },
      { status: 500 }
    );
  }
}

export async function handleUploadDocument(
  request: NextRequest,
  deps: DocumentsRouteDeps = getDefaultDeps(request.headers.get("authorization"))
) {
  try {
    const { user } = await authenticateSupabaseRequest({
      authorizationHeader: request.headers.get("authorization"),
      userRepository: deps.userRepository,
      verifySession: deps.verifySession,
    });

    const rate = await checkRateLimit({
      key: `documents:${user.id}`,
      limit: 20,
      windowSeconds: 60,
    });
    if (!rate.allowed) {
      return NextResponse.json(
        { error: "Upload rate limit exceeded.", code: "RATE_LIMITED" },
        { status: 429 }
      );
    }

    const formData = await request.formData();
    const file = formData.get("file");
    if (!file || !(file instanceof File)) {
      return NextResponse.json(
        { error: "A PDF file field is required.", code: "MISSING_FILE" },
        { status: 400 }
      );
    }

    const wordCountRaw = formData.get("wordCount");
    const targetWordCount =
      typeof wordCountRaw === "string" && wordCountRaw.trim() !== ""
        ? Number(wordCountRaw)
        : undefined;

    if (
      targetWordCount !== undefined &&
      (!Number.isInteger(targetWordCount) ||
        targetWordCount <= 0 ||
        targetWordCount > 5000)
    ) {
      return NextResponse.json(
        { error: "wordCount must be an integer between 1 and 5000.", code: "VALIDATION_ERROR" },
        { status: 400 }
      );
    }

    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    const ingestionService = new DocumentIngestionService({
      documentRepository: deps.documentRepository,
      jobRepository: deps.jobRepository,
      storage: deps.storage,
      runInTransaction: deps.runInTransaction,
    });

    const result = await ingestionService.ingestPdf({
      userId: user.id,
      buffer,
      fileName: file.name,
      declaredMimeType: file.type || undefined,
      targetWordCount,
    });

    return NextResponse.json(
      {
        document: {
          id: result.document.id,
          fileName: result.document.fileName,
          mimeType: result.document.mimeType,
          byteSize: result.document.byteSize,
          sha256Hash: result.document.sha256Hash,
          createdAt: result.document.createdAt,
        },
        job: result.job
          ? {
              id: result.job.id,
              status: result.job.status,
              createdAt: result.job.createdAt,
            }
          : null,
        deduplicated: result.deduplicated,
      },
      { status: result.deduplicated ? 200 : 201 }
    );
  } catch (error: unknown) {
    if (error instanceof AuthenticationError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: 401 }
      );
    }
    if (error instanceof DocumentValidationError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: 400 }
      );
    }
    if (error instanceof StorageError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.statusCode }
      );
    }
    return NextResponse.json(
      { error: "Document upload failed." },
      { status: 500 }
    );
  }
}

export async function handleGetDocumentById(
  request: NextRequest,
  documentId: string,
  deps: DocumentsRouteDeps = getDefaultDeps(request.headers.get("authorization"))
) {
  try {
    const { user } = await authenticateSupabaseRequest({
      authorizationHeader: request.headers.get("authorization"),
      userRepository: deps.userRepository,
      verifySession: deps.verifySession,
    });

    const doc = await deps.documentRepository.findByIdForUser(
      documentId,
      user.id
    );
    if (!doc) {
      return NextResponse.json(
        { error: "Document not found.", code: "NOT_FOUND" },
        { status: 404 }
      );
    }

    const latestJob = await deps.jobRepository.findLatestByDocumentForUser(
      doc.id,
      user.id
    );

    const { searchParams } = new URL(request.url);
    const includeUrl = searchParams.get("download") === "true";
    const downloadUrl = includeUrl
      ? await deps.storage.getSignedDownloadUrl({
          storagePath: doc.storagePath,
          expiresInSeconds: 300,
        })
      : null;

    return NextResponse.json(
      {
        document: {
          id: doc.id,
          fileName: doc.fileName,
          mimeType: doc.mimeType,
          byteSize: doc.byteSize,
          sha256Hash: doc.sha256Hash,
          pageCount: doc.pageCount,
          createdAt: doc.createdAt,
          updatedAt: doc.updatedAt,
          processingStatus: latestJob?.status ?? null,
        },
        ...(downloadUrl ? { downloadUrl } : {}),
      },
      { status: 200 }
    );
  } catch (error: unknown) {
    if (error instanceof AuthenticationError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: 401 }
      );
    }
    if (error instanceof StorageError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.statusCode }
      );
    }
    return NextResponse.json(
      { error: "Failed to retrieve document." },
      { status: 500 }
    );
  }
}

export async function handleDeleteDocumentById(
  request: NextRequest,
  documentId: string,
  deps: DocumentsRouteDeps = getDefaultDeps(request.headers.get("authorization"))
) {
  try {
    const { user } = await authenticateSupabaseRequest({
      authorizationHeader: request.headers.get("authorization"),
      userRepository: deps.userRepository,
      verifySession: deps.verifySession,
    });

    const doc = await deps.documentRepository.findByIdForUser(
      documentId,
      user.id
    );
    if (!doc) {
      return NextResponse.json(
        { error: "Document not found.", code: "NOT_FOUND" },
        { status: 404 }
      );
    }

    // Delete Storage object first so a transient storage error does not leave an orphan file
    await deps.storage.deleteObject(doc.storagePath);

    const deleted = await deps.documentRepository.deleteForUser(
      doc.id,
      user.id
    );
    if (!deleted) {
      return NextResponse.json(
        { error: "Document not found.", code: "NOT_FOUND" },
        { status: 404 }
      );
    }

    return NextResponse.json({ deleted: true, id: doc.id }, { status: 200 });
  } catch (error: unknown) {
    if (error instanceof AuthenticationError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: 401 }
      );
    }
    if (error instanceof StorageError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.statusCode }
      );
    }
    return NextResponse.json(
      { error: "Failed to delete document." },
      { status: 500 }
    );
  }
}

export async function handleExtractDocumentById(
  request: NextRequest,
  documentId: string,
  deps: DocumentsRouteDeps = getDefaultDeps(request.headers.get("authorization"))
) {
  try {
    const { user } = await authenticateSupabaseRequest({
      authorizationHeader: request.headers.get("authorization"),
      userRepository: deps.userRepository,
      verifySession: deps.verifySession,
    });

    if (!deps.chunkRepository) {
      return NextResponse.json(
        { error: "Document chunk repository is not configured." },
        { status: 500 }
      );
    }

    let forceReextract = false;
    try {
      const body = (await request.json()) as { forceReextract?: boolean } | null;
      forceReextract = Boolean(body?.forceReextract);
    } catch {
      forceReextract = false;
    }

    const service = new DocumentExtractionService({
      documentRepository: deps.documentRepository,
      jobRepository: deps.jobRepository,
      chunkRepository: deps.chunkRepository,
      storage: deps.storage,
    });

    const result = await service.extractDocument({
      documentId,
      userId: user.id,
      forceReextract,
    });

    const status = result.ocrRequired ? 422 : 200;
    return NextResponse.json(result, { status });
  } catch (error: unknown) {
    if (error instanceof AuthenticationError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: 401 }
      );
    }
    if (error instanceof ExtractionServiceError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.statusCode }
      );
    }
    if (error instanceof PdfExtractionError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.statusCode }
      );
    }
    if (error instanceof StorageError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.statusCode }
      );
    }
    return NextResponse.json(
      { error: "Failed to extract document." },
      { status: 500 }
    );
  }
}

export async function handleAnalyzeDocumentById(
  request: NextRequest,
  documentId: string,
  deps: DocumentsRouteDeps = getDefaultDeps(request.headers.get("authorization"))
) {
  try {
    const { user } = await authenticateSupabaseRequest({
      authorizationHeader: request.headers.get("authorization"),
      userRepository: deps.userRepository,
      verifySession: deps.verifySession,
    });

    if (!deps.chunkRepository) {
      return NextResponse.json(
        { error: "Document chunk repository is not configured." },
        { status: 500 }
      );
    }

    let forceReanalyze = false;
    let isAsync =
      new URL(request.url).searchParams.get("async") === "true";
    try {
      const body = (await request.json()) as {
        forceReanalyze?: boolean;
        async?: boolean;
      } | null;
      forceReanalyze = Boolean(body?.forceReanalyze);
      if (typeof body?.async === "boolean") {
        isAsync = body.async;
      }
    } catch {
      forceReanalyze = false;
    }

    if (isAsync) {
      const queued = await enqueueDocumentAnalysis({
        documentId,
        userId: user.id,
        forceReanalyze,
        deps: {
          documentRepository: deps.documentRepository,
          jobRepository: deps.jobRepository,
          chunkRepository: deps.chunkRepository,
          usageService: deps.usageService,
        },
      });
      return NextResponse.json(queued, {
        status: queued.deduplicated ? 200 : 202,
      });
    }

    const service = new HierarchicalAnalysisService({
      documentRepository: deps.documentRepository,
      jobRepository: deps.jobRepository,
      chunkRepository: deps.chunkRepository,
      usageService: deps.usageService,
    });

    const result = await service.analyzeDocument({
      documentId,
      userId: user.id,
      forceReanalyze,
    });

    const status = result.status === "PARTIAL_FAILURE" ? 207 : 200;
    return NextResponse.json(result, { status });
  } catch (error: unknown) {
    if (error instanceof AuthenticationError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: 401 }
      );
    }
    if (error instanceof QuotaExceededError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: 429 }
      );
    }
    if (error instanceof HierarchicalAnalysisError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.statusCode }
      );
    }
    return NextResponse.json(
      { error: "Failed to analyze document." },
      { status: 500 }
    );
  }
}

export async function handleGetDocumentAnalysisById(
  request: NextRequest,
  documentId: string,
  deps: DocumentsRouteDeps = getDefaultDeps(request.headers.get("authorization"))
) {
  try {
    const { user } = await authenticateSupabaseRequest({
      authorizationHeader: request.headers.get("authorization"),
      userRepository: deps.userRepository,
      verifySession: deps.verifySession,
    });

    if (!deps.chunkRepository) {
      return NextResponse.json(
        { error: "Document chunk repository is not configured." },
        { status: 500 }
      );
    }

    const statusSnapshot = await getDocumentAnalysisStatus({
      documentId,
      userId: user.id,
      deps: {
        documentRepository: deps.documentRepository,
        jobRepository: deps.jobRepository,
        chunkRepository: deps.chunkRepository,
        usageService: deps.usageService,
      },
    });

    if (
      !statusSnapshot.consolidated &&
      !statusSnapshot.progress &&
      !statusSnapshot.job
    ) {
      return NextResponse.json(
        { error: "Consolidated analysis not found.", code: "ANALYSIS_NOT_FOUND" },
        { status: 404 }
      );
    }

    return NextResponse.json(statusSnapshot, { status: 200 });
  } catch (error: unknown) {
    if (error instanceof AuthenticationError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: 401 }
      );
    }
    if (error instanceof HierarchicalAnalysisError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.statusCode }
      );
    }
    return NextResponse.json(
      { error: "Failed to retrieve document analysis." },
      { status: 500 }
    );
  }
}

export async function handleCancelDocumentAnalysisById(
  request: NextRequest,
  documentId: string,
  deps: DocumentsRouteDeps = getDefaultDeps(request.headers.get("authorization"))
) {
  try {
    const { user } = await authenticateSupabaseRequest({
      authorizationHeader: request.headers.get("authorization"),
      userRepository: deps.userRepository,
      verifySession: deps.verifySession,
    });

    if (!deps.chunkRepository) {
      return NextResponse.json(
        { error: "Document chunk repository is not configured." },
        { status: 500 }
      );
    }

    const result = await cancelDocumentAnalysis({
      documentId,
      userId: user.id,
      deps: {
        documentRepository: deps.documentRepository,
        jobRepository: deps.jobRepository,
        chunkRepository: deps.chunkRepository,
        usageService: deps.usageService,
      },
    });

    return NextResponse.json(result, { status: 200 });
  } catch (error: unknown) {
    if (error instanceof AuthenticationError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: 401 }
      );
    }
    if (error instanceof HierarchicalAnalysisError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.statusCode }
      );
    }
    return NextResponse.json(
      { error: "Failed to stop document processing." },
      { status: 500 }
    );
  }
}

export async function handleGenerateFilacById(
  request: NextRequest,
  documentId: string,
  deps: DocumentsRouteDeps = getDefaultDeps(request.headers.get("authorization"))
) {
  try {
    const { user } = await authenticateSupabaseRequest({
      authorizationHeader: request.headers.get("authorization"),
      userRepository: deps.userRepository,
      verifySession: deps.verifySession,
    });

    if (!deps.chunkRepository || !deps.summaryRepository) {
      return NextResponse.json(
        { error: "FILAC repositories are not configured." },
        { status: 500 }
      );
    }

    let forceRegenerate = false;
    let provisional = false;
    try {
      const body = (await request.json()) as {
        forceRegenerate?: boolean;
        provisional?: boolean;
      } | null;
      forceRegenerate = Boolean(body?.forceRegenerate);
      provisional = Boolean(body?.provisional);
    } catch {
      forceRegenerate = false;
      provisional = false;
    }

    const service = new FilacGenerationService({
      documentRepository: deps.documentRepository,
      jobRepository: deps.jobRepository,
      chunkRepository: deps.chunkRepository,
      summaryRepository: deps.summaryRepository,
      usageService: deps.usageService,
    });

    if (provisional) {
      const payload = await service.generateProvisionalFilacSummary({
        documentId,
        userId: user.id,
      });
      return NextResponse.json(
        {
          provisional: true,
          available: Boolean(payload),
          payload,
        },
        { status: 200 }
      );
    }

    const result = await service.generateFilacSummary({
      documentId,
      userId: user.id,
      forceRegenerate,
    });

    return NextResponse.json(result, { status: 200 });
  } catch (error: unknown) {
    if (error instanceof AuthenticationError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: 401 }
      );
    }
    if (error instanceof QuotaExceededError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: 429 }
      );
    }
    if (error instanceof FilacGenerationError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.statusCode }
      );
    }
    if (error instanceof AIProviderError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.statusCode }
      );
    }
    return NextResponse.json(
      { error: "Failed to generate FILAC summary." },
      { status: 500 }
    );
  }
}

export async function handleGetFilacById(
  request: NextRequest,
  documentId: string,
  deps: DocumentsRouteDeps = getDefaultDeps(request.headers.get("authorization"))
) {
  try {
    const { user } = await authenticateSupabaseRequest({
      authorizationHeader: request.headers.get("authorization"),
      userRepository: deps.userRepository,
      verifySession: deps.verifySession,
    });

    if (!deps.chunkRepository || !deps.summaryRepository) {
      return NextResponse.json(
        { error: "FILAC repositories are not configured." },
        { status: 500 }
      );
    }

    const service = new FilacGenerationService({
      documentRepository: deps.documentRepository,
      jobRepository: deps.jobRepository,
      chunkRepository: deps.chunkRepository,
      summaryRepository: deps.summaryRepository,
      usageService: deps.usageService,
    });

    const { searchParams } = new URL(request.url);
    const view = searchParams.get("view");
    const sectionParam = searchParams.get("section");
    const versionParam = searchParams.get("version");
    const version = versionParam ? Number(versionParam) : undefined;

    if (view === "status") {
      const status = await service.getFilacStatus(documentId, user.id);
      return NextResponse.json(status, { status: 200 });
    }

    if (view === "versions") {
      const versions = await service.listFilacVersions(documentId, user.id);
      return NextResponse.json({ versions }, { status: 200 });
    }

    if (view === "evidence") {
      const evidence = await service.getFilacEvidence(documentId, user.id, version);
      return NextResponse.json({ evidence }, { status: 200 });
    }

    if (sectionParam) {
      const parsedKey = FilacSectionKeySchema.safeParse(sectionParam.toUpperCase());
      if (!parsedKey.success) {
        return NextResponse.json(
          { error: "Invalid FILAC section key.", code: "INVALID_SECTION" },
          { status: 400 }
        );
      }
      const section = await service.getFilacSection(
        documentId,
        user.id,
        parsedKey.data,
        version
      );
      if (!section) {
        return NextResponse.json(
          { error: "FILAC summary not found.", code: "FILAC_NOT_FOUND" },
          { status: 404 }
        );
      }
      return NextResponse.json({ section }, { status: 200 });
    }

    const payload = await service.getFilacSummary(documentId, user.id, version);
    if (!payload) {
      if (version === undefined) {
        const provisional = await service.getProvisionalFilacSummary(
          documentId,
          user.id
        );
        if (provisional) {
          const qaSnapshot = await getDocumentQaStatus({
            documentId,
            userId: user.id,
            deps: {
              documentRepository: deps.documentRepository,
              jobRepository: deps.jobRepository,
              chunkRepository: deps.chunkRepository,
              usageService: deps.usageService,
            },
          });
          return NextResponse.json(
            {
              filac: provisional,
              provisional: true,
              filacStatus: qaSnapshot.filacStatus,
              qaStatus: qaSnapshot.qaStatus,
            },
            { status: 200 }
          );
        }
      }
      return NextResponse.json(
        { error: "FILAC summary not found.", code: "FILAC_NOT_FOUND" },
        { status: 404 }
      );
    }

    const qaSnapshot = await getDocumentQaStatus({
      documentId,
      userId: user.id,
      deps: {
        documentRepository: deps.documentRepository,
        jobRepository: deps.jobRepository,
        chunkRepository: deps.chunkRepository,
        usageService: deps.usageService,
      },
    });
    return NextResponse.json(
      {
        filac: payload,
        provisional: false,
        filacStatus: "COMPLETED",
        qaStatus: qaSnapshot.qaStatus,
      },
      { status: 200 }
    );
  } catch (error: unknown) {
    if (error instanceof AuthenticationError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: 401 }
      );
    }
    if (error instanceof FilacGenerationError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.statusCode }
      );
    }
    if (error instanceof AIProviderError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.statusCode }
      );
    }
    return NextResponse.json(
      { error: "Failed to retrieve FILAC summary." },
      { status: 500 }
    );
  }
}

export async function handleIndexDocumentById(
  request: NextRequest,
  documentId: string,
  deps: DocumentsRouteDeps = getDefaultDeps(request.headers.get("authorization"))
) {
  try {
    const { user } = await authenticateSupabaseRequest({
      authorizationHeader: request.headers.get("authorization"),
      userRepository: deps.userRepository,
      verifySession: deps.verifySession,
    });

    if (!deps.chunkRepository) {
      return NextResponse.json(
        { error: "Document chunk repository is not configured." },
        { status: 500 }
      );
    }

    let forceReindex = false;
    let asyncMode = false;
    try {
      const body = (await request.json()) as {
        forceReindex?: boolean;
        async?: boolean;
      } | null;
      forceReindex = Boolean(body?.forceReindex);
      asyncMode = Boolean(body?.async);
    } catch {
      forceReindex = false;
      asyncMode = false;
    }

    if (asyncMode) {
      const enqueueResult = await enqueueDocumentQaIndexing({
        documentId,
        userId: user.id,
        forceReindex,
        deps: {
          documentRepository: deps.documentRepository,
          jobRepository: deps.jobRepository,
          chunkRepository: deps.chunkRepository,
          usageService: deps.usageService,
        },
      });
      return NextResponse.json(enqueueResult, {
        status: enqueueResult.accepted ? 202 : 200,
      });
    }

    const service = new HybridIndexingService({
      documentRepository: deps.documentRepository,
      jobRepository: deps.jobRepository,
      chunkRepository: deps.chunkRepository,
      usageService: deps.usageService,
    });

    const result = await service.indexDocument({
      documentId,
      userId: user.id,
      forceReindex,
    });

    return NextResponse.json(result, {
      status: result.status === "PARTIAL_FAILURE" ? 207 : 200,
    });
  } catch (error: unknown) {
    if (error instanceof AuthenticationError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: 401 }
      );
    }
    if (error instanceof HybridIndexingError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.statusCode }
      );
    }
    return NextResponse.json(
      { error: "Failed to index document." },
      { status: 500 }
    );
  }
}

export async function handleGetDocumentIndexStatusById(
  request: NextRequest,
  documentId: string,
  deps: DocumentsRouteDeps = getDefaultDeps(request.headers.get("authorization"))
) {
  try {
    const { user } = await authenticateSupabaseRequest({
      authorizationHeader: request.headers.get("authorization"),
      userRepository: deps.userRepository,
      verifySession: deps.verifySession,
    });

    if (!deps.chunkRepository) {
      return NextResponse.json(
        { error: "Document chunk repository is not configured." },
        { status: 500 }
      );
    }

    const service = new HybridIndexingService({
      documentRepository: deps.documentRepository,
      jobRepository: deps.jobRepository,
      chunkRepository: deps.chunkRepository,
      usageService: deps.usageService,
    });

    const [status, qaSnapshot] = await Promise.all([
      service.getIndexingStatus(documentId, user.id),
      getDocumentQaStatus({
        documentId,
        userId: user.id,
        deps: {
          documentRepository: deps.documentRepository,
          jobRepository: deps.jobRepository,
          chunkRepository: deps.chunkRepository,
          usageService: deps.usageService,
        },
      }),
    ]);
    return NextResponse.json(
      {
        ...status,
        filacStatus: qaSnapshot.filacStatus,
        qaStatus: qaSnapshot.qaStatus,
        qaState: qaSnapshot.qaState,
      },
      { status: 200 }
    );
  } catch (error: unknown) {
    if (error instanceof AuthenticationError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: 401 }
      );
    }
    if (error instanceof HybridIndexingError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.statusCode }
      );
    }
    return NextResponse.json(
      { error: "Failed to retrieve indexing status." },
      { status: 500 }
    );
  }
}

export async function handleDocumentRagQueryById(
  request: NextRequest,
  documentId: string,
  deps: DocumentsRouteDeps = getDefaultDeps(request.headers.get("authorization"))
) {
  try {
    const { user } = await authenticateSupabaseRequest({
      authorizationHeader: request.headers.get("authorization"),
      userRepository: deps.userRepository,
      verifySession: deps.verifySession,
    });

    if (!deps.chunkRepository) {
      return NextResponse.json(
        { error: "Document chunk repository is not configured." },
        { status: 500 }
      );
    }

    const body = (await request.json()) as {
      question?: string;
      topKFilac?: number;
      topKEvidence?: number;
      minSimilarity?: number;
    };

    if (!body?.question || typeof body.question !== "string") {
      return NextResponse.json(
        { error: "Question is required.", code: "INVALID_QUESTION" },
        { status: 400 }
      );
    }

    const service = new HybridQaService({
      documentRepository: deps.documentRepository,
      jobRepository: deps.jobRepository,
      chunkRepository: deps.chunkRepository,
      usageService: deps.usageService,
    });

    const result = await service.askQuestion({
      userId: user.id,
      documentId,
      question: body.question,
      topKFilac: body.topKFilac,
      topKEvidence: body.topKEvidence,
      minSimilarity: body.minSimilarity,
    });

    return NextResponse.json(result, { status: 200 });
  } catch (error: unknown) {
    if (error instanceof AuthenticationError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: 401 }
      );
    }
    if (error instanceof QuotaExceededError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: 429 }
      );
    }
    if (error instanceof HybridQaError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.statusCode }
      );
    }
    return NextResponse.json(
      { error: "Failed to answer legal question." },
      { status: 500 }
    );
  }
}

export async function handleGetDocumentRagQueryById(
  request: NextRequest,
  documentId: string,
  queryId: string,
  deps: DocumentsRouteDeps = getDefaultDeps(request.headers.get("authorization"))
) {
  try {
    const { user } = await authenticateSupabaseRequest({
      authorizationHeader: request.headers.get("authorization"),
      userRepository: deps.userRepository,
      verifySession: deps.verifySession,
    });

    if (!deps.chunkRepository) {
      return NextResponse.json(
        { error: "Document chunk repository is not configured." },
        { status: 500 }
      );
    }

    const service = new HybridQaService({
      documentRepository: deps.documentRepository,
      jobRepository: deps.jobRepository,
      chunkRepository: deps.chunkRepository,
      usageService: deps.usageService,
    });

    const record = await service.getQueryById({
      documentId,
      userId: user.id,
      queryId,
    });
    if (!record) {
      return NextResponse.json(
        { error: "Query result not found.", code: "QUERY_NOT_FOUND" },
        { status: 404 }
      );
    }

    return NextResponse.json(record, { status: 200 });
  } catch (error: unknown) {
    if (error instanceof AuthenticationError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: 401 }
      );
    }
    if (error instanceof HybridQaError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.statusCode }
      );
    }
    return NextResponse.json(
      { error: "Failed to retrieve query result." },
      { status: 500 }
    );
  }
}
