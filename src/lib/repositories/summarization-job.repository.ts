import type { PrismaClient } from "@prisma/client";
import type {
  CreateSummarizationJobInput,
  JobStatusValue,
  PaginatedResult,
  SummarizationJobRecord,
  SummarizationJobRepository,
} from "@/lib/repositories/types";

export class PrismaSummarizationJobRepository
  implements SummarizationJobRepository
{
  constructor(private readonly prisma: PrismaClient) {}

  async findByIdForUser(
    id: string,
    userId: string
  ): Promise<SummarizationJobRecord | null> {
    return this.prisma.summarizationJob.findFirst({
      where: { id, userId },
    });
  }

  async findLatestByDocumentForUser(
    documentId: string,
    userId: string
  ): Promise<SummarizationJobRecord | null> {
    return this.prisma.summarizationJob.findFirst({
      where: { documentId, userId },
      orderBy: { createdAt: "desc" },
    });
  }

  async create(
    input: CreateSummarizationJobInput
  ): Promise<SummarizationJobRecord> {
    return this.prisma.summarizationJob.create({
      data: {
        userId: input.userId,
        documentId: input.documentId ?? null,
        status: "QUEUED",
        aiProvider: input.aiProvider,
        modelName: input.modelName,
        targetWordCount: input.targetWordCount ?? null,
      },
    });
  }

  async updateStatusForUser(params: {
    id: string;
    userId: string;
    status: JobStatusValue;
    errorMessage?: string | null;
    startedAt?: Date | null;
    completedAt?: Date | null;
  }): Promise<SummarizationJobRecord | null> {
    const updated = await this.prisma.summarizationJob.updateMany({
      where: { id: params.id, userId: params.userId },
      data: {
        status: params.status,
        ...(params.errorMessage !== undefined
          ? { errorMessage: params.errorMessage }
          : {}),
        ...(params.startedAt !== undefined ? { startedAt: params.startedAt } : {}),
        ...(params.completedAt !== undefined
          ? { completedAt: params.completedAt }
          : {}),
      },
    });

    if (updated.count === 0) return null;
    return this.findByIdForUser(params.id, params.userId);
  }

  async claimProcessingLockForUser(params: {
    id: string;
    userId: string;
    staleCutoff: Date;
  }): Promise<SummarizationJobRecord | null> {
    const claimed = await this.prisma.summarizationJob.updateMany({
      where: {
        id: params.id,
        userId: params.userId,
        OR: [
          { status: { not: "PROCESSING" } },
          { updatedAt: { lt: params.staleCutoff } },
        ],
      },
      data: {
        status: "PROCESSING",
        errorMessage: null,
        startedAt: new Date(),
        completedAt: null,
      },
    });

    if (claimed.count === 0) return null;
    return this.findByIdForUser(params.id, params.userId);
  }

  /**
   * Atomically claims or creates a single active PROCESSING job per document
   * using a PostgreSQL transaction-scoped advisory lock (`pg_advisory_xact_lock`).
   * Prevents simultaneous initial-enqueue races across workers/processes.
   */
  async claimOrCreateProcessingJobForUser(params: {
    documentId: string;
    userId: string;
    aiProvider: string;
    modelName: string;
    staleCutoff: Date;
  }): Promise<{ claimed: boolean; job: SummarizationJobRecord }> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${params.documentId}))`;

      const latest = await tx.summarizationJob.findFirst({
        where: { documentId: params.documentId, userId: params.userId },
        orderBy: { createdAt: "desc" },
      });

      if (latest?.status === "PROCESSING" && latest.updatedAt >= params.staleCutoff) {
        return { claimed: false, job: latest };
      }

      if (!latest || latest.status === "COMPLETED") {
        const created = await tx.summarizationJob.create({
          data: {
            userId: params.userId,
            documentId: params.documentId,
            status: "PROCESSING",
            aiProvider: params.aiProvider,
            modelName: params.modelName,
            startedAt: new Date(),
          },
        });
        return { claimed: true, job: created };
      }

      const updated = await tx.summarizationJob.update({
        where: { id: latest.id },
        data: {
          status: "PROCESSING",
          errorMessage: null,
          startedAt: new Date(),
          completedAt: null,
        },
      });
      return { claimed: true, job: updated };
    });
  }

  async findInterruptedJobs(staleCutoff: Date): Promise<SummarizationJobRecord[]> {
    return this.prisma.summarizationJob.findMany({
      where: {
        documentId: { not: null },
        OR: [
          { status: "QUEUED" },
          { status: "PROCESSING", updatedAt: { lt: staleCutoff } },
        ],
      },
      orderBy: { updatedAt: "asc" },
      take: 25,
    });
  }

  async listByUser(params: {
    userId: string;
    limit?: number;
    cursor?: string;
  }): Promise<PaginatedResult<SummarizationJobRecord>> {
    const take = Math.max(1, Math.min(params.limit ?? 20, 100));
    const rows = await this.prisma.summarizationJob.findMany({
      where: { userId: params.userId },
      orderBy: { createdAt: "desc" },
      take: take + 1,
      ...(params.cursor ? { cursor: { id: params.cursor }, skip: 1 } : {}),
    });

    const hasMore = rows.length > take;
    const items = hasMore ? rows.slice(0, take) : rows;
    return {
      items,
      nextCursor: hasMore ? items[items.length - 1]?.id ?? null : null,
    };
  }
}
