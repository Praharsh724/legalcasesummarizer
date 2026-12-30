import type { PrismaClient } from "@prisma/client";
import type {
  CreateUsageEventInput,
  PaginatedResult,
  UsageEventRecord,
  UsageEventRepository,
} from "@/lib/repositories/types";

export class PrismaUsageEventRepository implements UsageEventRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async create(input: CreateUsageEventInput): Promise<UsageEventRecord> {
    return this.prisma.usageEvent.create({
      data: {
        userId: input.userId,
        provider: input.provider,
        modelName: input.modelName,
        tokensIn: input.tokensIn,
        tokensOut: input.tokensOut,
        cacheHit: input.cacheHit ?? false,
      },
    });
  }

  async listByUser(params: {
    userId: string;
    limit?: number;
    cursor?: string;
  }): Promise<PaginatedResult<UsageEventRecord>> {
    const take = Math.max(1, Math.min(params.limit ?? 20, 100));
    const rows = await this.prisma.usageEvent.findMany({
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

  async getTotalsForUserSince(userId: string, since: Date) {
    const agg = await this.prisma.usageEvent.aggregate({
      where: {
        userId,
        createdAt: { gte: since },
      },
      _count: { id: true },
      _sum: { tokensIn: true, tokensOut: true },
    });

    const cacheHits = await this.prisma.usageEvent.count({
      where: {
        userId,
        createdAt: { gte: since },
        cacheHit: true,
      },
    });

    return {
      totalRequests: agg._count.id,
      totalTokensIn: agg._sum.tokensIn ?? 0,
      totalTokensOut: agg._sum.tokensOut ?? 0,
      cacheHits,
    };
  }
}
