import { Prisma, PrismaClient } from "@prisma/client";

export interface PgvectorStatus {
  available: boolean;
  installed: boolean;
  installedVersion: string | null;
  availableVersion: string | null;
}

export interface VectorSearchResult {
  chunkId: string;
  documentId: string;
  content: string;
  similarity: number;
}

/**
 * Verifies whether the PostgreSQL `pgvector` (`vector`) extension is available
 * and installed on the connected database before running vector migrations.
 */
export async function checkPgvectorAvailability(
  prisma: Pick<PrismaClient, "$queryRaw">
): Promise<PgvectorStatus> {
  const availableRows = await prisma.$queryRaw<
    Array<{ name: string; default_version: string | null }>
  >(
    Prisma.sql`SELECT name, default_version FROM pg_available_extensions WHERE name = 'vector'`
  );

  const installedRows = await prisma.$queryRaw<
    Array<{ extname: string; extversion: string | null }>
  >(
    Prisma.sql`SELECT extname, extversion FROM pg_extension WHERE extname = 'vector'`
  );

  const availableRow = availableRows[0];
  const installedRow = installedRows[0];

  return {
    available: Boolean(availableRow),
    installed: Boolean(installedRow),
    installedVersion: installedRow?.extversion ?? null,
    availableVersion: availableRow?.default_version ?? null,
  };
}

/**
 * Parameterized pgvector cosine similarity query template for Phase 2B RAG.
 * Requires the `embedding` vector column migration to be applied first.
 */
export async function searchSimilarDocumentChunks(
  prisma: Pick<PrismaClient, "$queryRaw">,
  params: {
    userId: string;
    queryEmbedding: number[];
    limit?: number;
  }
): Promise<VectorSearchResult[]> {
  if (params.queryEmbedding.length === 0) {
    throw new Error("Query embedding vector must not be empty.");
  }

  const vectorLiteral = `[${params.queryEmbedding.map((n) => Number(n)).join(",")}]`;
  const limit = Math.max(1, Math.min(params.limit ?? 5, 50));

  return prisma.$queryRaw<VectorSearchResult[]>(
    Prisma.sql`
      SELECT
        id AS "chunkId",
        document_id AS "documentId",
        content,
        1 - (embedding <=> ${vectorLiteral}::vector) AS similarity
      FROM document_chunks
      WHERE user_id = ${params.userId}::uuid
        AND embedding_status = 'READY'
      ORDER BY embedding <=> ${vectorLiteral}::vector
      LIMIT ${limit}
    `
  );
}
