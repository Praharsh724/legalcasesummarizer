import type { PrismaClient } from "@prisma/client";
import type {
  CreateSummaryInput,
  PaginatedResult,
  SummaryRecord,
  SummaryRepository,
  UpsertMigratedSummaryInput,
} from "@/lib/repositories/types";

export class PrismaSummaryRepository implements SummaryRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async findByIdForUser(id: string, userId: string): Promise<SummaryRecord | null> {
    return this.prisma.summary.findFirst({
      where: { id, userId },
    });
  }

  async listByUserId(userId: string, limit = 20): Promise<SummaryRecord[]> {
    const take = Math.max(1, Math.min(limit, 100));
    return this.prisma.summary.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      take,
    });
  }

  async listByUser(params: {
    userId: string;
    limit?: number;
    cursor?: string;
    search?: string;
  }): Promise<PaginatedResult<SummaryRecord>> {
    const take = Math.max(1, Math.min(params.limit ?? 20, 100));
    const search = params.search?.trim();

    const rows = await this.prisma.summary.findMany({
      where: {
        userId: params.userId,
        ...(search
          ? {
              OR: [
                { facts: { contains: search, mode: "insensitive" } },
                { issues: { contains: search, mode: "insensitive" } },
                { law: { contains: search, mode: "insensitive" } },
                { analysis: { contains: search, mode: "insensitive" } },
                { conclusion: { contains: search, mode: "insensitive" } },
              ],
            }
          : {}),
      },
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

  async create(input: CreateSummaryInput): Promise<SummaryRecord> {
    return this.prisma.summary.create({
      data: {
        userId: input.userId,
        documentId: input.documentId ?? null,
        jobId: input.jobId ?? null,
        facts: input.facts,
        issues: input.issues,
        law: input.law,
        analysis: input.analysis,
        conclusion: input.conclusion,
      },
    });
  }

  async upsertMigratedSummary(
    input: UpsertMigratedSummaryInput
  ): Promise<SummaryRecord> {
    return this.prisma.summary.upsert({
      where: { legacyFirestoreId: input.legacyFirestoreId },
      create: {
        userId: input.userId,
        legacyFirestoreId: input.legacyFirestoreId,
        facts: input.facts,
        issues: input.issues,
        law: input.law,
        analysis: input.analysis,
        conclusion: input.conclusion,
        createdAt: input.createdAt,
      },
      update: {
        facts: input.facts,
        issues: input.issues,
        law: input.law,
        analysis: input.analysis,
        conclusion: input.conclusion,
      },
    });
  }

  async deleteForUser(id: string, userId: string): Promise<boolean> {
    const result = await this.prisma.summary.deleteMany({
      where: { id, userId },
    });
    return result.count > 0;
  }
}
