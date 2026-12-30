import dotenv from "dotenv";
dotenv.config({ path: ".env.local", override: true });

import { afterAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { NomicLocalEmbeddingProvider } from "@/lib/ai/embeddings/nomic-local.provider";
import { PrismaDocumentChunkRepository } from "@/lib/repositories/document-chunk.repository";
import { PrismaDocumentRepository } from "@/lib/repositories/document.repository";

const canRunLiveDb = Boolean(process.env.DATABASE_URL);

function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i]! * b[i]!;
    normA += a[i]! * a[i]!;
    normB += b[i]! * b[i]!;
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function l2Norm(v: number[]): number {
  return Math.sqrt(v.reduce((s, x) => s + x * x, 0));
}

describe.skipIf(!canRunLiveDb)(
  "Phase 3.2 Live Nomic Validation & Retrieval Isolation",
  () => {
    const prisma = new PrismaClient();
    const docRepo = new PrismaDocumentRepository(prisma);
    const chunkRepo = new PrismaDocumentChunkRepository(prisma);
    const createdUserIds: string[] = [];

    afterAll(async () => {
      for (const uid of createdUserIds) {
        await prisma.$executeRaw`
          DELETE FROM public.users WHERE id = ${uid}::uuid
        `;
      }
      await prisma.$disconnect();
    });

    it("validates 768-d normalization, semantic ranking, repeatability, batch parity, and bidirectional model/user isolation", async () => {
      const provider = new NomicLocalEmbeddingProvider();
      const memBeforeMb = Math.round(process.memoryUsage().rss / (1024 * 1024));

      const relatedDocText =
        "The Supreme Court held that consequential damages are capped at USD 75,000 under Clause 12 of the supply agreement.";
      const unrelatedDocText =
        "The municipal zoning board approved a parking variance for a residential bakery on Oak Street.";
      const queryText = "What is the consequential damages cap?";

      const coldStartBegin = Date.now();
      const relatedVec = await provider.embedDocument(relatedDocText);
      const coldStartMs = Date.now() - coldStartBegin;

      const unrelatedVec = await provider.embedDocument(unrelatedDocText);
      const relatedVecRepeat = await provider.embedDocument(relatedDocText);
      const batchVecs = await provider.embedDocuments([
        relatedDocText,
        unrelatedDocText,
      ]);

      const queryBegin = Date.now();
      const queryVec = await provider.embedQuery(queryText);
      const queryLatencyMs = Date.now() - queryBegin;
      const memAfterMb = Math.round(process.memoryUsage().rss / (1024 * 1024));

      // 1. Dimensions & L2 normalization
      for (const vec of [relatedVec, unrelatedVec, queryVec, batchVecs[0]!, batchVecs[1]!]) {
        expect(vec).toHaveLength(768);
        expect(l2Norm(vec)).toBeCloseTo(1, 5);
      }

      // 2. Semantic ranking: related legal text > unrelated text
      const simRelated = cosineSimilarity(queryVec, relatedVec);
      const simUnrelated = cosineSimilarity(queryVec, unrelatedVec);
      expect(simRelated).toBeGreaterThan(simUnrelated);

      // 3. Repeated inference & batch parity (q8 quantized batching introduces slight padding variance)
      expect(cosineSimilarity(relatedVec, relatedVecRepeat)).toBeGreaterThan(0.9999);
      expect(cosineSimilarity(relatedVec, batchVecs[0]!)).toBeGreaterThan(0.97);
      expect(cosineSimilarity(unrelatedVec, batchVecs[1]!)).toBeGreaterThan(0.97);

      // 4. Bidirectional model isolation + cross-user isolation in Supabase pgvector
      const runId = Date.now();
      const ownerRows = await prisma.$queryRaw<Array<{ id: string }>>`
        INSERT INTO public.users (firebase_uid, email)
        VALUES (${`nomic-val-owner-${runId}`}, ${`nomic-val-owner-${runId}@example.com`})
        RETURNING id::text
      `;
      const ownerId = ownerRows[0]!.id;
      createdUserIds.push(ownerId);

      const otherRows = await prisma.$queryRaw<Array<{ id: string }>>`
        INSERT INTO public.users (firebase_uid, email)
        VALUES (${`nomic-val-other-${runId}`}, ${`nomic-val-other-${runId}@example.com`})
        RETURNING id::text
      `;
      const otherUserId = otherRows[0]!.id;
      createdUserIds.push(otherUserId);

      const doc = await docRepo.create({
        userId: ownerId,
        fileName: "nomic-validation.pdf",
        mimeType: "application/pdf",
        byteSize: 1024,
        sha256Hash: `nomic-val-${runId}`.padEnd(64, "0").slice(0, 64),
        storagePath: `${ownerId}/nomic-validation.pdf`,
      });

      await chunkRepo.createMany([
        {
          documentId: doc.id,
          userId: ownerId,
          chunkIndex: 0,
          pageNumber: 1,
          content: relatedDocText,
          embeddingModel: provider.modelName,
          embeddingDimensions: 768,
        },
        {
          documentId: doc.id,
          userId: ownerId,
          chunkIndex: 1,
          pageNumber: 2,
          content: "Legacy Gemini chunk.",
          embeddingModel: "gemini-embedding-001",
          embeddingDimensions: 768,
        },
      ]);

      const chunks = await chunkRepo.listByDocumentForUser(doc.id, ownerId);
      await chunkRepo.updateChunkEmbedding({
        chunkId: chunks[0]!.id,
        userId: ownerId,
        embedding: relatedVec,
        embeddingModel: provider.modelName,
        embeddingDimensions: 768,
      });
      await chunkRepo.updateChunkEmbedding({
        chunkId: chunks[1]!.id,
        userId: ownerId,
        embedding: relatedVec,
        embeddingModel: "gemini-embedding-001",
        embeddingDimensions: 768,
      });

      // Nomic search retrieves ONLY Nomic chunk
      const nomicMatches = await chunkRepo.similaritySearch({
        userId: ownerId,
        queryEmbedding: queryVec,
        embeddingModel: provider.modelName,
        topK: 5,
        minSimilarity: 0.1,
      });
      expect(nomicMatches).toHaveLength(1);
      expect(nomicMatches[0]!.chunkIndex).toBe(0);

      // Gemini search retrieves ONLY Gemini chunk (never Nomic chunk)
      const geminiMatches = await chunkRepo.similaritySearch({
        userId: ownerId,
        queryEmbedding: queryVec,
        embeddingModel: "gemini-embedding-001",
        topK: 5,
        minSimilarity: 0.1,
      });
      expect(geminiMatches).toHaveLength(1);
      expect(geminiMatches[0]!.chunkIndex).toBe(1);

      // Cross-user search returns 0
      const crossUserMatches = await chunkRepo.similaritySearch({
        userId: otherUserId,
        queryEmbedding: queryVec,
        embeddingModel: provider.modelName,
        topK: 5,
        minSimilarity: 0.1,
      });
      expect(crossUserMatches).toHaveLength(0);

      console.log(
        "PHASE_3_2_VALIDATION_METRICS:",
        JSON.stringify({
          coldStartMs,
          queryLatencyMs,
          memBeforeMb,
          memAfterMb,
          simRelated,
          simUnrelated,
          repeatability: cosineSimilarity(relatedVec, relatedVecRepeat),
          batchParity: cosineSimilarity(relatedVec, batchVecs[0]!),
        })
      );
    }, 120_000);
  }
);
