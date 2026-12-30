import { Prisma, type PrismaClient } from "@prisma/client";
import {
  getActiveEmbeddingDimensions,
  getActiveEmbeddingModel,
} from "@/lib/ai/config/ai-config";
import type {
  BatchChunkEmbeddingUpdateItem,
  CreateDocumentChunkInput,
  DocumentChunkRecord,
  DocumentChunkRepository,
  SimilarChunkMatch,
  UpdateChunkEmbeddingsBatchParams,
  UpdateChunkEmbeddingsBatchResult,
} from "@/lib/repositories/types";

export class PrismaDocumentChunkRepository implements DocumentChunkRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async createMany(chunks: CreateDocumentChunkInput[]): Promise<number> {
    if (chunks.length === 0) return 0;

    const result = await this.prisma.documentChunk.createMany({
      data: chunks.map((chunk) => ({
        documentId: chunk.documentId,
        userId: chunk.userId,
        chunkIndex: chunk.chunkIndex,
        pageNumber: chunk.pageNumber ?? null,
        content: chunk.content,
        tokenCount: chunk.tokenCount ?? null,
        metadata: (chunk.metadata ?? undefined) as Prisma.InputJsonValue | undefined,
        embeddingModel: chunk.embeddingModel ?? getActiveEmbeddingModel(),
        embeddingDimensions: chunk.embeddingDimensions ?? getActiveEmbeddingDimensions(),
        embeddingStatus: "PENDING",
      })),
      skipDuplicates: true,
    });

    return result.count;
  }

  async updateChunkEmbedding(params: {
    chunkId: string;
    userId: string;
    embedding: number[];
    embeddingModel: string;
    embeddingDimensions: number;
  }): Promise<void> {
    if (params.embedding.length !== params.embeddingDimensions) {
      throw new Error(
        `Embedding dimension mismatch: expected ${params.embeddingDimensions}, got ${params.embedding.length}.`
      );
    }

    const vectorLiteral = `[${params.embedding.map((n) => Number(n)).join(",")}]`;
    await this.prisma.$executeRaw(
      Prisma.sql`
        UPDATE public.document_chunks
        SET embedding = ${vectorLiteral}::vector,
            embedding_model = ${params.embeddingModel},
            embedding_dimensions = ${params.embeddingDimensions},
            embedding_status = 'READY'
        WHERE id = ${params.chunkId}::uuid
          AND user_id = ${params.userId}::uuid
      `
    );
  }

  /**
   * Atomically persists a batch of validated 768-d chunk embeddings using
   * parameterized PostgreSQL `UPDATE ... FROM (VALUES ...)` with strict
   * user and document ownership enforcement.
   */
  async updateChunkEmbeddingsBatchForUser(
    params: UpdateChunkEmbeddingsBatchParams
  ): Promise<UpdateChunkEmbeddingsBatchResult> {
    if (!params.userId || typeof params.userId !== "string" || params.userId.trim() === "") {
      throw new Error("Invalid userId for batch chunk embedding update.");
    }
    if (
      params.documentId !== undefined &&
      (typeof params.documentId !== "string" || params.documentId.trim() === "")
    ) {
      throw new Error("Invalid documentId for batch chunk embedding update.");
    }
    if (!Array.isArray(params.items) || params.items.length === 0) {
      return { updatedCount: 0, batchCount: 0, dedupedCount: 0 };
    }

    const expectedDims = getActiveEmbeddingDimensions();
    const dedupedById = new Map<string, BatchChunkEmbeddingUpdateItem>();

    for (let i = 0; i < params.items.length; i += 1) {
      const item = params.items[i];
      if (!item || typeof item.chunkId !== "string" || item.chunkId.trim() === "") {
        throw new Error(`Invalid chunkId at batch index ${i}.`);
      }
      if (
        typeof item.embeddingModel !== "string" ||
        item.embeddingModel.trim() === ""
      ) {
        throw new Error(`Invalid embeddingModel for chunk ${item.chunkId}.`);
      }
      if (
        !Number.isInteger(item.embeddingDimensions) ||
        item.embeddingDimensions !== expectedDims
      ) {
        throw new Error(
          `Invalid embeddingDimensions for chunk ${item.chunkId}: expected ${expectedDims}, got ${item.embeddingDimensions}.`
        );
      }
      if (
        !Array.isArray(item.embedding) ||
        item.embedding.length !== item.embeddingDimensions
      ) {
        throw new Error(
          `Embedding dimension mismatch for chunk ${item.chunkId}: expected ${item.embeddingDimensions}, got ${item.embedding?.length ?? 0}.`
        );
      }
      for (let k = 0; k < item.embedding.length; k += 1) {
        const val = item.embedding[k];
        if (typeof val !== "number" || !Number.isFinite(val)) {
          throw new Error(
            `Non-finite embedding value for chunk ${item.chunkId} at index ${k}.`
          );
        }
      }
      dedupedById.set(item.chunkId, item);
    }

    const dedupedItems = Array.from(dedupedById.values());
    const dedupedCount = params.items.length - dedupedItems.length;
    const batchSize = Math.max(1, Math.min(params.batchSize ?? 100, 500));

    let updatedCount = 0;
    let batchCount = 0;

    const docFilter = params.documentId
      ? Prisma.sql`AND dc.document_id = ${params.documentId}::uuid`
      : Prisma.empty;

    for (let i = 0; i < dedupedItems.length; i += batchSize) {
      const slice = dedupedItems.slice(i, i + batchSize);
      const valueRows = slice.map((item) => {
        const vectorLiteral = `[${item.embedding.map((n) => Number(n)).join(",")}]`;
        return Prisma.sql`(${item.chunkId}::uuid, ${vectorLiteral}::vector, ${item.embeddingModel}::text, ${item.embeddingDimensions}::integer)`;
      });

      const affected = await this.prisma.$transaction(async (tx) => {
        return tx.$executeRaw(
          Prisma.sql`
            UPDATE public.document_chunks AS dc
            SET embedding = v.embedding,
                embedding_model = v.embedding_model,
                embedding_dimensions = v.embedding_dimensions,
                embedding_status = 'READY'
            FROM (VALUES ${Prisma.join(valueRows)}) AS v(id, embedding, embedding_model, embedding_dimensions)
            WHERE dc.id = v.id
              AND dc.user_id = ${params.userId}::uuid
              AND EXISTS (
                SELECT 1
                FROM public.documents d
                WHERE d.id = dc.document_id
                  AND d.user_id = ${params.userId}::uuid
              )
              ${docFilter}
          `
        );
      });

      updatedCount += Number(affected);
      batchCount += 1;
    }

    return { updatedCount, batchCount, dedupedCount };
  }

  async markChunkEmbeddingFailed(chunkId: string, userId: string): Promise<void> {
    await this.prisma.documentChunk.updateMany({
      where: { id: chunkId, userId },
      data: { embeddingStatus: "FAILED" },
    });
  }

  async updateChunkMetadataForUser(params: {
    chunkId: string;
    userId: string;
    metadata: Record<string, unknown>;
  }): Promise<void> {
    await this.prisma.documentChunk.updateMany({
      where: { id: params.chunkId, userId: params.userId },
      data: { metadata: params.metadata as Prisma.InputJsonValue },
    });
  }

  /**
   * Atomically updates a single top-level key in `metadata` JSONB using
   * PostgreSQL `jsonb_set` so concurrent progress and checkpoint writes never
   * overwrite each other's sibling keys.
   */
  async mergeChunkMetadataKeyForUser(params: {
    chunkId: string;
    userId: string;
    key: string;
    value: unknown;
  }): Promise<void> {
    const jsonValue = JSON.stringify(params.value);
    await this.prisma.$executeRaw`
      UPDATE public.document_chunks
      SET metadata = jsonb_set(
        COALESCE(metadata, '{}'::jsonb),
        ARRAY[${params.key}]::text[],
        ${jsonValue}::jsonb,
        true
      )
      WHERE id = ${params.chunkId}::uuid
        AND user_id = ${params.userId}::uuid
    `;
  }

  async listByDocumentForUser(
    documentId: string,
    userId: string,
    limit = 100
  ): Promise<DocumentChunkRecord[]> {
    const take = Math.max(1, Math.min(limit, 5000));
    return this.prisma.documentChunk.findMany({
      where: { documentId, userId },
      orderBy: { chunkIndex: "asc" },
      take,
    });
  }

  /**
   * Deterministically retrieves all chunks for an owned document using
   * cursor-based pagination over `chunkIndex` so large 150-500+ page
   * judgments are never silently truncated at 500 chunks.
   */
  async listAllByDocumentForUser(
    documentId: string,
    userId: string,
    batchSize = 500
  ): Promise<DocumentChunkRecord[]> {
    const take = Math.max(1, Math.min(batchSize, 1000));
    const all: DocumentChunkRecord[] = [];
    let lastChunkIndex: number | null = null;

    while (true) {
      const batch: DocumentChunkRecord[] =
        await this.prisma.documentChunk.findMany({
        where: {
          documentId,
          userId,
          ...(lastChunkIndex !== null
            ? { chunkIndex: { gt: lastChunkIndex } }
            : {}),
        },
        orderBy: { chunkIndex: "asc" },
        take,
      });

      if (batch.length === 0) break;
      all.push(...batch);
      lastChunkIndex = batch[batch.length - 1].chunkIndex;
      if (batch.length < take) break;
    }

    return all;
  }

  async deleteByDocumentForUser(
    documentId: string,
    userId: string
  ): Promise<number> {
    const result = await this.prisma.documentChunk.deleteMany({
      where: { documentId, userId },
    });
    return result.count;
  }

  async similaritySearch(params: {
    userId: string;
    queryEmbedding: number[];
    embeddingModel?: string;
    topK?: number;
    minSimilarity?: number;
    documentIds?: string[];
    collectionType?: "FILAC_KNOWLEDGE" | "ORIGINAL_EVIDENCE";
    filacSection?: string;
  }): Promise<SimilarChunkMatch[]> {
    const expectedDims = getActiveEmbeddingDimensions();
    if (params.queryEmbedding.length !== expectedDims) {
      throw new Error(
        `Query embedding must have ${expectedDims} dimensions, received ${params.queryEmbedding.length}.`
      );
    }

    const activeEmbeddingModel =
      params.embeddingModel ?? getActiveEmbeddingModel();
    const vectorLiteral = `[${params.queryEmbedding.map((n) => Number(n)).join(",")}]`;
    const topK = Math.max(1, Math.min(params.topK ?? 5, 50));
    const minSimilarity = params.minSimilarity ?? 0;

    const modelFilter = Prisma.sql`AND dc.embedding_model = ${activeEmbeddingModel}`;

    const docFilter =
      params.documentIds && params.documentIds.length > 0
        ? Prisma.sql`AND dc.document_id = ANY(${params.documentIds}::uuid[])`
        : Prisma.empty;

    const collectionFilter = params.collectionType
      ? Prisma.sql`AND dc.metadata->>'collectionType' = ${params.collectionType}`
      : Prisma.empty;

    const sectionFilter = params.filacSection
      ? Prisma.sql`AND dc.metadata->>'filacSection' = ${params.filacSection}`
      : Prisma.empty;

    return this.prisma.$queryRaw<SimilarChunkMatch[]>(
      Prisma.sql`
        SELECT
          dc.id AS "chunkId",
          dc.document_id AS "documentId",
          d.file_name AS "fileName",
          dc.page_number AS "pageNumber",
          dc.chunk_index AS "chunkIndex",
          dc.content,
          dc.metadata,
          (1 - (dc.embedding <=> ${vectorLiteral}::vector))::float8 AS similarity
        FROM public.document_chunks dc
        INNER JOIN public.documents d ON d.id = dc.document_id
        WHERE dc.user_id = ${params.userId}::uuid
          AND d.user_id = ${params.userId}::uuid
          AND dc.embedding_status = 'READY'
          AND dc.embedding IS NOT NULL
          ${modelFilter}
          ${docFilter}
          ${collectionFilter}
          ${sectionFilter}
          AND (1 - (dc.embedding <=> ${vectorLiteral}::vector)) >= ${minSimilarity}
        ORDER BY dc.embedding <=> ${vectorLiteral}::vector
        LIMIT ${topK}
      `
    );
  }
}
