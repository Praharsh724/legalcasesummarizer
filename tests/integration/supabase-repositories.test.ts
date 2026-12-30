import "dotenv/config";
import dotenv from "dotenv";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { PrismaDocumentRepository } from "@/lib/repositories/document.repository";
import { PrismaSummaryRepository } from "@/lib/repositories/summary.repository";
import { PrismaSummarizationJobRepository } from "@/lib/repositories/summarization-job.repository";
import { PrismaDocumentChunkRepository } from "@/lib/repositories/document-chunk.repository";
import { PrismaUsageEventRepository } from "@/lib/repositories/usage-event.repository";

dotenv.config({ path: ".env.local" });

const hasDatabaseUrl = Boolean(process.env.DATABASE_URL);

describe.skipIf(!hasDatabaseUrl)(
  "Phase 2 Live Supabase PostgreSQL & pgvector Integration Tests",
  () => {
    const prisma = new PrismaClient();
    const docRepo = new PrismaDocumentRepository(prisma);
    const summaryRepo = new PrismaSummaryRepository(prisma);
    const jobRepo = new PrismaSummarizationJobRepository(prisma);
    const chunkRepo = new PrismaDocumentChunkRepository(prisma);
    const usageRepo = new PrismaUsageEventRepository(prisma);

    const runId = Date.now().toString();
    let ownerId = "";
    let otherUserId = "";
    let documentId = "";

    beforeAll(async () => {
      const ownerRows = await prisma.$queryRaw<Array<{ id: string }>>`
        INSERT INTO public.users (firebase_uid, email, display_name)
        VALUES (${`test-owner-${runId}`}, ${`test-owner-${runId}@example.com`}, 'Test Owner')
        RETURNING id::text AS id
      `;
      const otherRows = await prisma.$queryRaw<Array<{ id: string }>>`
        INSERT INTO public.users (firebase_uid, email, display_name)
        VALUES (${`test-other-${runId}`}, ${`test-other-${runId}@example.com`}, 'Other User')
        RETURNING id::text AS id
      `;
      ownerId = ownerRows[0]!.id;
      otherUserId = otherRows[0]!.id;
    });

    afterAll(async () => {
      const ids = [ownerId, otherUserId].filter(Boolean);
      if (ids.length > 0) {
        await prisma.$executeRaw`
          DELETE FROM public.users WHERE id = ANY(${ids}::uuid[])
        `;
      }
      await prisma.$disconnect();
    });

    it("persists documents and enforces cross-user ownership isolation", async () => {
      const doc = await docRepo.create({
        userId: ownerId,
        fileName: "motion-to-dismiss.pdf",
        mimeType: "application/pdf",
        byteSize: 2048,
        sha256Hash: `hash-${runId}`,
        storagePath: `private/users/${ownerId}/motion-to-dismiss.pdf`,
        pageCount: 2,
      });
      documentId = doc.id;

      expect(await docRepo.findByIdForUser(doc.id, ownerId)).not.toBeNull();
      // Cross-user read & delete must fail
      expect(await docRepo.findByIdForUser(doc.id, otherUserId)).toBeNull();
      expect(await docRepo.deleteForUser(doc.id, otherUserId)).toBe(false);
    });

    it("persists summarization jobs and summaries with ownership checks", async () => {
      const job = await jobRepo.create({
        userId: ownerId,
        documentId,
        aiProvider: "gemini",
        modelName: "gemini-2.5-flash",
      });
      const updatedJob = await jobRepo.updateStatusForUser({
        id: job.id,
        userId: ownerId,
        status: "COMPLETED",
        completedAt: new Date(),
      });
      expect(updatedJob?.status).toBe("COMPLETED");
      expect(
        await jobRepo.updateStatusForUser({
          id: job.id,
          userId: otherUserId,
          status: "FAILED",
        })
      ).toBeNull();

      const summary = await summaryRepo.create({
        userId: ownerId,
        documentId,
        jobId: job.id,
        facts: "Plaintiff filed breach of contract claim.",
        issues: "Whether the forum selection clause applies.",
        law: "28 U.S.C. § 1404(a).",
        analysis: "The clause is mandatory and enforceable.",
        conclusion: "Motion to transfer granted.",
      });
      expect(await summaryRepo.findByIdForUser(summary.id, otherUserId)).toBeNull();

      const search = await summaryRepo.listByUser({
        userId: ownerId,
        search: "forum selection",
      });
      expect(search.items.some((s) => s.id === summary.id)).toBe(true);
    });

    it("inserts 768-d pgvector chunks and retrieves user-scoped cosine matches", async () => {
      const inserted = await chunkRepo.createMany([
        {
          documentId,
          userId: ownerId,
          chunkIndex: 0,
          pageNumber: 2,
          content: "The forum selection clause mandates venue in Delaware.",
          tokenCount: 10,
        },
      ]);
      expect(inserted).toBe(1);

      const chunks = await chunkRepo.listByDocumentForUser(documentId, ownerId);
      expect(chunks).toHaveLength(1);

      const vec = new Array(768).fill(0);
      vec[0] = 1;
      await chunkRepo.updateChunkEmbedding({
        chunkId: chunks[0]!.id,
        userId: ownerId,
        embedding: vec,
        embeddingModel: "googleai/gemini-embedding-001",
        embeddingDimensions: 768,
      });

      const ownerMatches = await chunkRepo.similaritySearch({
        userId: ownerId,
        queryEmbedding: vec,
        embeddingModel: "googleai/gemini-embedding-001",
        topK: 3,
        minSimilarity: 0.9,
      });
      expect(ownerMatches).toHaveLength(1);
      expect(ownerMatches[0]!.pageNumber).toBe(2);

      // Cross-user pgvector search must return 0 results
      const otherMatches = await chunkRepo.similaritySearch({
        userId: otherUserId,
        queryEmbedding: vec,
        embeddingModel: "googleai/gemini-embedding-001",
        topK: 3,
        minSimilarity: 0.9,
      });
      expect(otherMatches).toHaveLength(0);
    });

    it("records and aggregates usage events", async () => {
      await usageRepo.create({
        userId: ownerId,
        provider: "gemini",
        modelName: "gemini-2.5-flash",
        tokensIn: 1200,
        tokensOut: 400,
      });
      const totals = await usageRepo.getTotalsForUserSince(
        ownerId,
        new Date(Date.now() - 60_000)
      );
      expect(totals.totalRequests).toBeGreaterThanOrEqual(1);
      expect(totals.totalTokensIn).toBeGreaterThanOrEqual(1200);
    });
  }
);
