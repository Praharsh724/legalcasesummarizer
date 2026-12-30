import {
  AI_CONFIG,
  getDefaultChatModel,
} from "@/lib/ai/config/ai-config";
import { estimateTokenCount } from "@/lib/documents/chunker";
import {
  normalizeLegalPages,
  type NormalizedDocumentResult,
} from "@/lib/documents/normalizer";
import {
  extractPdfDetailed,
  PdfExtractionError,
  type DetailedPdfExtractionResult,
  type PdfExtractionOptions,
} from "@/lib/documents/pdf-extractor";
import {
  buildSourceProvenance,
  type ProvenanceUnit,
} from "@/lib/documents/provenance";
import {
  detectLegalStructure,
  type LegalStructureCandidates,
} from "@/lib/documents/structure-detector";
import type {
  DocumentChunkRepository,
  DocumentRepository,
  SummarizationJobRecord,
  SummarizationJobRepository,
} from "@/lib/repositories/types";
import type { DocumentStorageAdapter } from "@/lib/storage/types";

export const EXTRACTION_PIPELINE_VERSION = "3.2.0";
export const STALE_JOB_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes for interrupted job recovery

export class ExtractionServiceError extends Error {
  public readonly code: string;
  public readonly statusCode: number;

  constructor(message: string, code: string, statusCode: number) {
    super(message);
    this.name = "ExtractionServiceError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface ExtractDocumentParams {
  documentId: string;
  userId: string;
  forceReextract?: boolean;
  extractionOptions?: PdfExtractionOptions;
}

export interface ExtractDocumentResult {
  documentId: string;
  jobId: string;
  status: "COMPLETED" | "OCR_REQUIRED";
  deduplicated: boolean;
  pageCount: number;
  emptyPageCount: number;
  scannedPageCount: number;
  ocrRequired: boolean;
  provenanceUnitCount: number;
  structure: LegalStructureCandidates | null;
  metrics: {
    extractionDurationMs: number;
    normalizationDurationMs: number;
    memoryDeltaBytes: number;
    originalCharCount: number;
    normalizedCharCount: number;
  } | null;
}

export interface DocumentExtractionDeps {
  documentRepository: DocumentRepository;
  jobRepository: SummarizationJobRepository;
  chunkRepository: DocumentChunkRepository;
  storage: DocumentStorageAdapter;
}

export class DocumentExtractionService {
  constructor(private readonly deps: DocumentExtractionDeps) {}

  async extractDocument(
    params: ExtractDocumentParams
  ): Promise<ExtractDocumentResult> {
    const doc = await this.deps.documentRepository.findByIdForUser(
      params.documentId,
      params.userId
    );
    if (!doc) {
      throw new ExtractionServiceError(
        "Document not found.",
        "DOCUMENT_NOT_FOUND",
        404
      );
    }

    let job: SummarizationJobRecord | null =
      await this.deps.jobRepository.findLatestByDocumentForUser(
        doc.id,
        params.userId
      );

    // Idempotency: if already extracted with chunks present and not forcing re-extraction,
    // preserve existing chunks and downstream Phase 3.3/3.4 checkpoints even if a later
    // analysis job failed or is in progress.
    if (
      !params.forceReextract &&
      doc.extractedText !== null &&
      doc.pageCount !== null
    ) {
      const existingChunks = this.deps.chunkRepository.listAllByDocumentForUser
        ? await this.deps.chunkRepository.listAllByDocumentForUser(
            doc.id,
            params.userId
          )
        : await this.deps.chunkRepository.listByDocumentForUser(
            doc.id,
            params.userId,
            5000
          );
      if (existingChunks.length > 0 || job?.status === "COMPLETED") {
        return {
          documentId: doc.id,
          jobId: job?.id ?? doc.id,
          status: "COMPLETED",
          deduplicated: true,
          pageCount: doc.pageCount,
          emptyPageCount: 0,
          scannedPageCount: 0,
          ocrRequired: false,
          provenanceUnitCount: existingChunks.length,
          structure: null,
          metrics: null,
        };
      }
    }

    // Duplicate processing protection & interrupted job recovery
    if (job?.status === "PROCESSING") {
      const startedAtMs = job.startedAt ? job.startedAt.getTime() : 0;
      const elapsedMs = Date.now() - startedAtMs;
      if (elapsedMs < STALE_JOB_TIMEOUT_MS) {
        throw new ExtractionServiceError(
          "Document extraction is already in progress.",
          "EXTRACTION_IN_PROGRESS",
          409
        );
      }
      // Otherwise treat as stale/interrupted and allow recovery
    }

    if (!job || job.status === "COMPLETED") {
      job = await this.deps.jobRepository.create({
        userId: params.userId,
        documentId: doc.id,
        aiProvider: AI_CONFIG.defaultProvider,
        modelName: getDefaultChatModel(AI_CONFIG.defaultProvider),
      });
    }

    const activeJob = await this.deps.jobRepository.updateStatusForUser({
      id: job.id,
      userId: params.userId,
      status: "PROCESSING",
      errorMessage: null,
      startedAt: new Date(),
      completedAt: null,
    });

    const jobId = activeJob?.id ?? job.id;

    try {
      const buffer = await this.deps.storage.downloadPrivateBuffer(doc.storagePath);
      const rawExtraction: DetailedPdfExtractionResult = await extractPdfDetailed(
        buffer,
        params.extractionOptions
      );

      if (rawExtraction.ocrRequired) {
        await this.deps.documentRepository.updateExtractionForUser({
          id: doc.id,
          userId: params.userId,
          pageCount: rawExtraction.pageCount,
          extractedText: null,
        });

        await this.deps.jobRepository.updateStatusForUser({
          id: jobId,
          userId: params.userId,
          status: "FAILED",
          errorMessage:
            "OCR_REQUIRED: Document appears to be scanned or image-based with insufficient extractable text.",
          completedAt: new Date(),
        });

        return {
          documentId: doc.id,
          jobId,
          status: "OCR_REQUIRED",
          deduplicated: false,
          pageCount: rawExtraction.pageCount,
          emptyPageCount: rawExtraction.emptyPageCount,
          scannedPageCount: rawExtraction.scannedPageCount,
          ocrRequired: true,
          provenanceUnitCount: 0,
          structure: null,
          metrics: {
            extractionDurationMs: rawExtraction.durationMs,
            normalizationDurationMs: 0,
            memoryDeltaBytes: rawExtraction.memoryDeltaBytes,
            originalCharCount: rawExtraction.fullRawText.length,
            normalizedCharCount: 0,
          },
        };
      }

      const normalized: NormalizedDocumentResult = normalizeLegalPages(
        rawExtraction.pages
      );
      const structure = detectLegalStructure(
        normalized.fullNormalizedText,
        normalized.pages
      );
      const provenanceUnits: ProvenanceUnit[] = buildSourceProvenance({
        documentId: doc.id,
        pages: normalized.pages,
        structure,
      });

      const extractableUnits = provenanceUnits.filter(
        (u) => u.normalizedText.length > 0
      );

      // Replace prior PENDING chunks atomically for idempotent re-extraction
      await this.deps.chunkRepository.deleteByDocumentForUser(
        doc.id,
        params.userId
      );

      if (extractableUnits.length > 0) {
        await this.deps.chunkRepository.createMany(
          extractableUnits.map((unit, idx) => ({
            documentId: doc.id,
            userId: params.userId,
            chunkIndex: unit.extractionOrder,
            pageNumber: unit.pageNumber,
            content: unit.normalizedText,
            tokenCount: estimateTokenCount(unit.normalizedText),
            metadata: {
              documentId: unit.documentId,
              pageNumber: unit.pageNumber,
              paragraphNumber: unit.paragraphNumber,
              sectionHeading: unit.sectionHeading,
              extractionOrder: unit.extractionOrder,
              extractionStatus: unit.extractionStatus,
              originalText: unit.originalText,
              extractionVersion: EXTRACTION_PIPELINE_VERSION,
              ...(idx === 0
                ? {
                    pdfMetadata: rawExtraction.metadata,
                    structureCandidates: structure,
                  }
                : {}),
            },
          }))
        );
      }

      await this.deps.documentRepository.updateExtractionForUser({
        id: doc.id,
        userId: params.userId,
        pageCount: rawExtraction.pageCount,
        extractedText: normalized.fullNormalizedText,
      });

      await this.deps.jobRepository.updateStatusForUser({
        id: jobId,
        userId: params.userId,
        status: "COMPLETED",
        errorMessage: null,
        completedAt: new Date(),
      });

      return {
        documentId: doc.id,
        jobId,
        status: "COMPLETED",
        deduplicated: false,
        pageCount: rawExtraction.pageCount,
        emptyPageCount: rawExtraction.emptyPageCount,
        scannedPageCount: rawExtraction.scannedPageCount,
        ocrRequired: false,
        provenanceUnitCount: extractableUnits.length,
        structure,
        metrics: {
          extractionDurationMs: rawExtraction.durationMs,
          normalizationDurationMs: normalized.stats.durationMs,
          memoryDeltaBytes: rawExtraction.memoryDeltaBytes,
          originalCharCount: normalized.stats.originalCharCount,
          normalizedCharCount: normalized.stats.normalizedCharCount,
        },
      };
    } catch (error) {
      const safeMessage =
        error instanceof PdfExtractionError
          ? `${error.code}: ${error.message}`
          : error instanceof Error
          ? error.message.slice(0, 300)
          : "Document extraction failed.";

      await this.deps.jobRepository.updateStatusForUser({
        id: jobId,
        userId: params.userId,
        status: "FAILED",
        errorMessage: safeMessage,
        completedAt: new Date(),
      });

      throw error;
    }
  }
}
