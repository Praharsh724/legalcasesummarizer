export type JobStatusValue = "QUEUED" | "PROCESSING" | "COMPLETED" | "FAILED";
export type EmbeddingStatusValue = "PENDING" | "READY" | "FAILED";

export interface UserRecord {
  id: string;
  supabaseAuthId: string | null;
  firebaseUid: string | null;
  email: string;
  displayName: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface UpsertUserBySupabaseAuthIdInput {
  supabaseAuthId: string;
  email: string;
  displayName?: string | null;
}

export interface DocumentRecord {
  id: string;
  userId: string;
  fileName: string;
  mimeType: string;
  byteSize: number;
  sha256Hash: string;
  storagePath: string;
  pageCount: number | null;
  extractedText: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreateDocumentInput {
  id?: string;
  userId: string;
  fileName: string;
  mimeType: string;
  byteSize: number;
  sha256Hash: string;
  storagePath: string;
  pageCount?: number | null;
  extractedText?: string | null;
}

export interface SummarizationJobRecord {
  id: string;
  userId: string;
  documentId: string | null;
  status: JobStatusValue;
  aiProvider: string;
  modelName: string;
  targetWordCount: number | null;
  errorMessage: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreateSummarizationJobInput {
  userId: string;
  documentId?: string | null;
  aiProvider: string;
  modelName: string;
  targetWordCount?: number | null;
}

export interface SummaryRecord {
  id: string;
  userId: string;
  documentId: string | null;
  jobId: string | null;
  legacyFirestoreId: string | null;
  facts: string;
  issues: string;
  law: string;
  analysis: string;
  conclusion: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreateSummaryInput {
  userId: string;
  documentId?: string | null;
  jobId?: string | null;
  facts: string;
  issues: string;
  law: string;
  analysis: string;
  conclusion: string;
}

export interface UpsertMigratedSummaryInput {
  userId: string;
  legacyFirestoreId: string;
  facts: string;
  issues: string;
  law: string;
  analysis: string;
  conclusion: string;
  createdAt: Date;
}

export interface DocumentChunkRecord {
  id: string;
  documentId: string;
  userId: string;
  chunkIndex: number;
  pageNumber: number | null;
  content: string;
  tokenCount: number | null;
  metadata: unknown;
  embeddingModel: string | null;
  embeddingDimensions: number | null;
  embeddingStatus: EmbeddingStatusValue;
  createdAt: Date;
}

export interface CreateDocumentChunkInput {
  documentId: string;
  userId: string;
  chunkIndex: number;
  pageNumber?: number | null;
  content: string;
  tokenCount?: number | null;
  metadata?: Record<string, unknown> | null;
  embeddingModel?: string;
  embeddingDimensions?: number;
}

export interface SimilarChunkMatch {
  chunkId: string;
  documentId: string;
  fileName: string;
  pageNumber: number | null;
  chunkIndex: number;
  content: string;
  metadata: unknown;
  similarity: number;
}

export interface UsageEventRecord {
  id: string;
  userId: string;
  provider: string;
  modelName: string;
  tokensIn: number;
  tokensOut: number;
  cacheHit: boolean;
  createdAt: Date;
}

export interface CreateUsageEventInput {
  userId: string;
  provider: string;
  modelName: string;
  tokensIn: number;
  tokensOut: number;
  cacheHit?: boolean;
}

export interface PaginatedResult<T> {
  items: T[];
  nextCursor: string | null;
}

export interface UserRepository {
  findById(id: string): Promise<UserRecord | null>;
  findBySupabaseAuthId(supabaseAuthId: string): Promise<UserRecord | null>;
  upsertBySupabaseAuthId(input: UpsertUserBySupabaseAuthIdInput): Promise<UserRecord>;
}

export interface DocumentRepository {
  findByIdForUser(id: string, userId: string): Promise<DocumentRecord | null>;
  findByHashForUser(sha256Hash: string, userId: string): Promise<DocumentRecord | null>;
  listByUser(params: { userId: string; limit?: number; cursor?: string }): Promise<PaginatedResult<DocumentRecord>>;
  create(input: CreateDocumentInput): Promise<DocumentRecord>;
  updateExtractionForUser(params: {
    id: string;
    userId: string;
    pageCount: number | null;
    extractedText: string | null;
  }): Promise<DocumentRecord | null>;
  deleteForUser(id: string, userId: string): Promise<boolean>;
}

export interface SummaryRepository {
  findByIdForUser(id: string, userId: string): Promise<SummaryRecord | null>;
  listByUserId(userId: string, limit?: number): Promise<SummaryRecord[]>;
  listByUser(params: {
    userId: string;
    limit?: number;
    cursor?: string;
    search?: string;
  }): Promise<PaginatedResult<SummaryRecord>>;
  create(input: CreateSummaryInput): Promise<SummaryRecord>;
  upsertMigratedSummary(input: UpsertMigratedSummaryInput): Promise<SummaryRecord>;
  deleteForUser(id: string, userId: string): Promise<boolean>;
}

export interface SummarizationJobRepository {
  findByIdForUser(id: string, userId: string): Promise<SummarizationJobRecord | null>;
  findLatestByDocumentForUser(
    documentId: string,
    userId: string
  ): Promise<SummarizationJobRecord | null>;
  create(input: CreateSummarizationJobInput): Promise<SummarizationJobRecord>;
  updateStatusForUser(params: {
    id: string;
    userId: string;
    status: JobStatusValue;
    errorMessage?: string | null;
    startedAt?: Date | null;
    completedAt?: Date | null;
  }): Promise<SummarizationJobRecord | null>;
  listByUser(params: { userId: string; limit?: number; cursor?: string }): Promise<PaginatedResult<SummarizationJobRecord>>;
  claimProcessingLockForUser?(params: {
    id: string;
    userId: string;
    staleCutoff: Date;
  }): Promise<SummarizationJobRecord | null>;
  claimOrCreateProcessingJobForUser?(params: {
    documentId: string;
    userId: string;
    aiProvider: string;
    modelName: string;
    staleCutoff: Date;
  }): Promise<{ claimed: boolean; job: SummarizationJobRecord }>;
  findInterruptedJobs?(staleCutoff: Date): Promise<SummarizationJobRecord[]>;
}

export interface BatchChunkEmbeddingUpdateItem {
  chunkId: string;
  embedding: number[];
  embeddingModel: string;
  embeddingDimensions: number;
}

export interface UpdateChunkEmbeddingsBatchParams {
  userId: string;
  documentId?: string;
  items: BatchChunkEmbeddingUpdateItem[];
  batchSize?: number;
}

export interface UpdateChunkEmbeddingsBatchResult {
  updatedCount: number;
  batchCount: number;
  dedupedCount: number;
}

export interface DocumentChunkRepository {
  createMany(chunks: CreateDocumentChunkInput[]): Promise<number>;
  updateChunkEmbedding(params: {
    chunkId: string;
    userId: string;
    embedding: number[];
    embeddingModel: string;
    embeddingDimensions: number;
  }): Promise<void>;
  updateChunkEmbeddingsBatchForUser?(
    params: UpdateChunkEmbeddingsBatchParams
  ): Promise<UpdateChunkEmbeddingsBatchResult>;
  markChunkEmbeddingFailed(chunkId: string, userId: string): Promise<void>;
  updateChunkMetadataForUser?(params: {
    chunkId: string;
    userId: string;
    metadata: Record<string, unknown>;
  }): Promise<void>;
  mergeChunkMetadataKeyForUser?(params: {
    chunkId: string;
    userId: string;
    key: string;
    value: unknown;
  }): Promise<void>;
  listByDocumentForUser(documentId: string, userId: string, limit?: number): Promise<DocumentChunkRecord[]>;
  listAllByDocumentForUser?(documentId: string, userId: string, batchSize?: number): Promise<DocumentChunkRecord[]>;
  deleteByDocumentForUser(documentId: string, userId: string): Promise<number>;
  similaritySearch(params: {
    userId: string;
    queryEmbedding: number[];
    embeddingModel?: string;
    topK?: number;
    minSimilarity?: number;
    documentIds?: string[];
    collectionType?: "FILAC_KNOWLEDGE" | "ORIGINAL_EVIDENCE";
    filacSection?: string;
  }): Promise<SimilarChunkMatch[]>;
}

export interface UsageEventRepository {
  create(input: CreateUsageEventInput): Promise<UsageEventRecord>;
  listByUser(params: { userId: string; limit?: number; cursor?: string }): Promise<PaginatedResult<UsageEventRecord>>;
  getTotalsForUserSince(userId: string, since: Date): Promise<{
    totalRequests: number;
    totalTokensIn: number;
    totalTokensOut: number;
    cacheHits: number;
  }>;
}
