import type { PrismaClient } from "@prisma/client";
import type {
  CreateDocumentInput,
  DocumentRecord,
  DocumentRepository,
  PaginatedResult,
} from "@/lib/repositories/types";

export class PrismaDocumentRepository implements DocumentRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async findByIdForUser(id: string, userId: string): Promise<DocumentRecord | null> {
    return this.prisma.document.findFirst({
      where: { id, userId },
    });
  }

  async findByHashForUser(
    sha256Hash: string,
    userId: string
  ): Promise<DocumentRecord | null> {
    return this.prisma.document.findFirst({
      where: { sha256Hash, userId },
      orderBy: { createdAt: "desc" },
    });
  }

  async listByUser(params: {
    userId: string;
    limit?: number;
    cursor?: string;
  }): Promise<PaginatedResult<DocumentRecord>> {
    const take = Math.max(1, Math.min(params.limit ?? 20, 100));
    const rows = await this.prisma.document.findMany({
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

  async create(input: CreateDocumentInput): Promise<DocumentRecord> {
    return this.prisma.document.create({
      data: {
        ...(input.id ? { id: input.id } : {}),
        userId: input.userId,
        fileName: input.fileName,
        mimeType: input.mimeType,
        byteSize: input.byteSize,
        sha256Hash: input.sha256Hash,
        storagePath: input.storagePath,
        pageCount: input.pageCount ?? null,
        extractedText: input.extractedText ?? null,
      },
    });
  }

  async updateExtractionForUser(params: {
    id: string;
    userId: string;
    pageCount: number | null;
    extractedText: string | null;
  }): Promise<DocumentRecord | null> {
    const result = await this.prisma.document.updateMany({
      where: { id: params.id, userId: params.userId },
      data: {
        pageCount: params.pageCount,
        extractedText: params.extractedText,
      },
    });
    if (result.count === 0) return null;
    return this.findByIdForUser(params.id, params.userId);
  }

  async deleteForUser(id: string, userId: string): Promise<boolean> {
    const result = await this.prisma.document.deleteMany({
      where: { id, userId },
    });
    return result.count > 0;
  }
}
