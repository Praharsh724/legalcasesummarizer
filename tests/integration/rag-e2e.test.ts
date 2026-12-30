import dotenv from "dotenv";
dotenv.config({ path: ".env.local", override: true });

import { afterAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { validateDocumentBuffer } from "@/lib/documents/validation";
import { chunkExtractedPages } from "@/lib/documents/chunker";
import { generateAndPersistChunkEmbeddings } from "@/lib/ai/embeddings/embedding.service";
import { retrieveRelevantPassages } from "@/lib/ai/retrieval/rag-retrieval.service";
import { AI_CONFIG, getDefaultChatModel } from "@/lib/ai/config/ai-config";
import { answerLegalQuestionWithRag } from "@/lib/ai/chains/legal-workflows";
import { PrismaDocumentRepository } from "@/lib/repositories/document.repository";
import { PrismaDocumentChunkRepository } from "@/lib/repositories/document-chunk.repository";

const canRunLiveRag = Boolean(
  process.env.DATABASE_URL && process.env.GROQ_API_KEY
);

describe.skipIf(!canRunLiveRag)(
  "Phase 2 Live RAG End-to-End (Supabase pgvector + Nomic 768-d + Groq openai/gpt-oss-120b)",
  () => {
    const prisma = new PrismaClient();
    const docRepo = new PrismaDocumentRepository(prisma);
    const chunkRepo = new PrismaDocumentChunkRepository(prisma);

    let testUserId = "";

    afterAll(async () => {
      if (testUserId) {
        await prisma.$executeRaw`
          DELETE FROM public.users WHERE id = ${testUserId}::uuid
        `;
      }
      await prisma.$disconnect();
    });

    it(
      "validates, chunks, embeds (768-d), retrieves via pgvector, and generates a cited answer",
      async () => {
        const runId = Date.now().toString();
        const syntheticPdf = Buffer.from("%PDF-1.4\n%Live RAG E2E Fixture", "utf8");
        const validated = validateDocumentBuffer({
          buffer: syntheticPdf,
          fileName: "rag-e2e-case.pdf",
        });

        const pages = [
          {
            pageNumber: 1,
            text: "Case No. 2026-CV-900. Plaintiff Horizon Labs filed a breach of contract claim against Vertex Systems.",
          },
          {
            pageNumber: 2,
            text: "Section 12.4 of the Agreement caps consequential damages at $75,000 USD and mandates binding arbitration in Austin, Texas.",
          },
        ];

        const chunks = chunkExtractedPages(pages, { chunkSize: 500, chunkOverlap: 40 });
        expect(chunks.length).toBeGreaterThanOrEqual(2);

        const userRows = await prisma.$queryRaw<Array<{ id: string }>>`
          INSERT INTO public.users (firebase_uid, email)
          VALUES (${`rag-e2e-${runId}`}, ${`rag-e2e-${runId}@example.com`})
          RETURNING id::text AS id
        `;
        const user = userRows[0]!;
        testUserId = user.id;

        const doc = await docRepo.create({
          userId: user.id,
          fileName: validated.fileName,
          mimeType: validated.mimeType,
          byteSize: validated.byteSize,
          sha256Hash: validated.sha256Hash,
          storagePath: `private/users/${user.id}/${validated.fileName}`,
          pageCount: 2,
        });

        await chunkRepo.createMany(
          chunks.map((c) => ({
            documentId: doc.id,
            userId: user.id,
            chunkIndex: c.chunkIndex,
            pageNumber: c.pageNumber,
            content: c.content,
            tokenCount: c.tokenCount,
            metadata: c.metadata,
          }))
        );

        const storedChunks = await chunkRepo.listByDocumentForUser(doc.id, user.id);
        const embedResult = await generateAndPersistChunkEmbeddings({
          chunks: storedChunks,
          userId: user.id,
          chunkRepository: chunkRepo,
        });
        expect(embedResult.embedded).toBe(storedChunks.length);
        expect(embedResult.failed).toBe(0);

        const passages = await retrieveRelevantPassages({
          userId: user.id,
          query: "What is the consequential damages cap and where is arbitration held?",
          topK: 2,
          minSimilarity: 0.3,
          chunkRepository: chunkRepo,
        });
        expect(passages.length).toBeGreaterThanOrEqual(1);
        expect(passages[0]!.documentId).toBe(doc.id);
        expect(passages[0]!.pageNumber).toBe(2);

        const ragResponse = await answerLegalQuestionWithRag({
          question: "What is the consequential damages cap and where is arbitration held?",
          passages,
        });
        expect(ragResponse.provider).toBe(AI_CONFIG.defaultProvider);
        expect(ragResponse.modelName).toBe(getDefaultChatModel());
        expect(ragResponse.data.answer).toContain("75,000");
        expect(ragResponse.data.citations.length).toBeGreaterThanOrEqual(1);
        expect(ragResponse.data.citations[0]!.documentId).toBe(doc.id);
        expect(ragResponse.data.citations[0]!.pageNumber).toBe(2);
      },
      30_000
    );
  }
);
