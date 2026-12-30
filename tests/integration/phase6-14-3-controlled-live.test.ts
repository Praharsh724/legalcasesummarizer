import crypto from "node:crypto";
import path from "node:path";
import dotenv from "dotenv";
import { describe, expect, it } from "vitest";
import { getGroqRateLimitController } from "@/lib/ai/providers/groq-rate-limiter";
import { getEmbeddingProvider } from "@/lib/ai/embeddings/embedding-provider";
import { flushDurableAIUsageWrites } from "@/lib/ai/telemetry/postgres-usage-sink";
import { getPrismaClient } from "@/lib/db/prisma";
import { extractPdfDetailed } from "@/lib/documents/pdf-extractor";
import { normalizeLegalText } from "@/lib/documents/normalizer";
import { PrismaDocumentChunkRepository } from "@/lib/repositories/document-chunk.repository";
import { PrismaDocumentRepository } from "@/lib/repositories/document.repository";
import { PrismaSummarizationJobRepository } from "@/lib/repositories/summarization-job.repository";
import { PrismaSummaryRepository } from "@/lib/repositories/summary.repository";
import { FilacGenerationService } from "@/lib/services/filac-generation.service";
import {
  HierarchicalAnalysisService,
  isSegmentCheckpointCompatible,
} from "@/lib/services/hierarchical-analysis.service";

dotenv.config({ path: path.resolve(process.cwd(), ".env.local") });

function buildSmallJudgmentPdf(): Buffer {
  const pagesLines = [
    [
      "IN THE HIGH COURT OF JUDICATURE",
      "Civil Appeal No. 402 of 2025",
      "1. The Appellant, Apex Logistics Ltd., entered into a supply contract dated 10 March 2023 with the Respondent, Metro Freight Corp.",
      "2. The Respondent alleged a delay of 14 days in delivery and withheld payment of INR 4,50,000.",
      "3. The Trial Court dismissed the Respondent's counterclaim for liquidated damages on 18 August 2024.",
    ],
    [
      "4. Issue: Whether the Respondent was entitled to withhold payment under Section 73 of the Indian Contract Act, 1872 without proving actual loss.",
      "5. Law: Under Section 73 and Section 74 of the Indian Contract Act, 1872, as interpreted in Fateh Chand v. Balkishan Dass (1963), actual damage or reasonable compensation must be proved.",
      "6. Application & Conclusion: The Court finds that the Respondent failed to adduce evidence of actual loss caused by the 14-day delay. The appeal is allowed and the Respondent is directed to release INR 4,50,000 with 6% annual interest.",
    ],
  ];

  const objects: string[] = [];
  const pageObjNums: number[] = [];
  let nextObj = 4;
  const contentObjs: Array<{ num: number; body: string }> = [];

  for (const lines of pagesLines) {
    const pageNum = nextObj++;
    const contentNum = nextObj++;
    pageObjNums.push(pageNum);
    const streamLines = ["BT", "/F1 11 Tf"];
    let y = 740;
    for (const line of lines) {
      const escaped = line
        .replace(/\\/g, "\\\\")
        .replace(/\(/g, "\\(")
        .replace(/\)/g, "\\)");
      streamLines.push(`1 0 0 1 54 ${y} Tm (${escaped}) Tj`);
      y -= 32;
    }
    streamLines.push("ET");
    const stream = streamLines.join("\n");
    contentObjs.push({
      num: pageNum,
      body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentNum} 0 R >>`,
    });
    contentObjs.push({
      num: contentNum,
      body: `<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`,
    });
  }

  objects.push(`1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`);
  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(" ")}] /Count ${pagesLines.length} >>\nendobj\n`
  );
  objects.push(
    `3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n`
  );
  for (const obj of contentObjs) {
    objects.push(`${obj.num} 0 obj\n${obj.body}\nendobj\n`);
  }

  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, "latin1"));
    pdf += obj;
  }
  const xrefOffset = Buffer.byteLength(pdf, "latin1");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

const runLive = process.env.RUN_PHASE_6_14_3_LIVE === "true";

describe.skipIf(!runLive)("Phase 6.14.3 — Controlled Live Groq Validation", () => {
  it("runs small-PDF extraction, Nomic embedding, hierarchical analysis, FILAC, checkpoint reuse, and telemetry verification", async () => {
    const prisma = getPrismaClient();
    const docRepo = new PrismaDocumentRepository(prisma);
    const chunkRepo = new PrismaDocumentChunkRepository(prisma);
    const jobRepo = new PrismaSummarizationJobRepository(prisma);
    const summaryRepo = new PrismaSummaryRepository(prisma);

    // Use existing test user without touching 5154.pdf
    const userId = "fc89ca55-4c11-4059-a934-d95bc4789036";
    const pdfBuffer = buildSmallJudgmentPdf();
    const extracted = await extractPdfDetailed(pdfBuffer);
    expect(extracted.pageCount).toBe(2);

    const normalizedPages = extracted.pages.map((p) => ({
      pageNumber: p.pageNumber,
      text: normalizeLegalText(p.rawText).normalizedText,
    }));
    const fullText = normalizedPages.map((p) => p.text).join("\n\n");
    const uniqueSuffix = Date.now();
    const sha256Hash = crypto
      .createHash("sha256")
      .update(`${fullText}:${uniqueSuffix}`)
      .digest("hex");

    const doc = await docRepo.create({
      userId,
      fileName: `phase6-14-3-small-${uniqueSuffix}.pdf`,
      mimeType: "application/pdf",
      byteSize: pdfBuffer.length,
      sha256Hash,
      storagePath: `${userId}/documents/test-${uniqueSuffix}/small.pdf`,
      pageCount: extracted.pageCount,
      extractedText: fullText,
    });

    // Generate Nomic 768-d embeddings for the 2 pages
    const embedder = getEmbeddingProvider();
    const vectors = await embedder.embedDocuments(
      normalizedPages.map((p) => p.text)
    );
    expect(vectors).toHaveLength(2);
    expect(vectors[0]).toHaveLength(768);

    await chunkRepo.createMany(
      normalizedPages.map((p, idx) => ({
        userId,
        documentId: doc.id,
        chunkIndex: idx,
        pageNumber: p.pageNumber,
        content: p.text,
        tokenCount: Math.ceil(p.text.length / 4),
        metadata: {
          pageNumber: p.pageNumber,
          normalizedText: p.text,
          collectionType: "ORIGINAL_EVIDENCE",
        },
      }))
    );

    const savedChunks = await chunkRepo.listByDocumentForUser(doc.id, userId, 10);
    for (let i = 0; i < savedChunks.length; i += 1) {
      await chunkRepo.updateChunkEmbedding({
        chunkId: savedChunks[i].id,
        userId,
        embedding: vectors[i],
        embeddingModel: embedder.modelName,
        embeddingDimensions: embedder.dimensions,
      });
    }

    // Step 2a: Hierarchical Analysis (live Groq)
    const analysisService = new HierarchicalAnalysisService({
      documentRepository: docRepo,
      jobRepository: jobRepo,
      chunkRepository: chunkRepo,
    });
    const analysisRes = await analysisService.analyzeDocument({
      documentId: doc.id,
      userId,
    });
    expect(analysisRes.status).toBe("COMPLETED");
    expect(analysisRes.segmentCount).toBe(1);

    // Step 4: Verify checkpoint persistence & reuse (no duplicate Groq calls!)
    const analysisReuse = await analysisService.analyzeDocument({
      documentId: doc.id,
      userId,
    });
    expect(analysisReuse.deduplicated).toBe(true);
    expect(analysisReuse.totalModelCalls).toBe(0);

    const updatedChunks = await chunkRepo.listByDocumentForUser(doc.id, userId, 10);
    const savedSeg = (updatedChunks[0].metadata as Record<string, unknown>)
      ?.phase33Segment as Parameters<typeof isSegmentCheckpointCompatible>[0];
    expect(savedSeg?.fingerprint).toBeTruthy();
    expect(savedSeg?.contentHash).toBeTruthy();

    // Step 2b: FILAC Generation (live Groq)
    const filacService = new FilacGenerationService({
      documentRepository: docRepo,
      jobRepository: jobRepo,
      chunkRepository: chunkRepo,
      summaryRepository: summaryRepo,
    });
    const filacRes = await filacService.generateFilacSummary({
      documentId: doc.id,
      userId,
    });
    expect(filacRes.payload.facts.summaryText.length).toBeGreaterThan(20);
    expect(filacRes.payload.issues.summaryText.length).toBeGreaterThan(20);
    expect(filacRes.payload.law.summaryText.length).toBeGreaterThan(20);
    expect(filacRes.payload.application.summaryText.length).toBeGreaterThan(20);
    expect(filacRes.payload.conclusion.summaryText.length).toBeGreaterThan(20);

    // Flush & inspect durable telemetry
    await flushDurableAIUsageWrites(5000);
    const attempts = await prisma.$queryRawUnsafe<
      Array<{
        processing_stage: string;
        attempt_number: number;
        http_status: number | null;
        tokens_in: number | null;
        tokens_out: number | null;
        duration_ms: number;
        success: boolean;
        error_category: string | null;
      }>
    >(
      `SELECT processing_stage, attempt_number, http_status, tokens_in, tokens_out, duration_ms, success, error_category
       FROM public.ai_usage_attempts WHERE document_id = '${doc.id}'::uuid ORDER BY created_at ASC`
    );

    const rateSnapshot = getGroqRateLimitController().getSnapshot();
    console.log(
      "PHASE_6_14_3_LIVE_METRICS:",
      JSON.stringify({
        documentId: doc.id,
        fileName: doc.fileName,
        analysisRes: {
          status: analysisRes.status,
          segmentCount: analysisRes.segmentCount,
          completedSegments: analysisRes.completedSegments,
          failedSegments: analysisRes.failedSegments,
          totalTokensIn: analysisRes.totalTokensIn,
          totalTokensOut: analysisRes.totalTokensOut,
          totalModelCalls: analysisRes.totalModelCalls,
          totalRetries: analysisRes.totalRetries,
          durationMs: analysisRes.durationMs,
        },
        filacSummaryId: filacRes.payload.summaryId,
        filacStatus: filacRes.payload.status,
        overallValidationStatus: filacRes.payload.overallValidationStatus,
        attempts,
        rateLimitHeaders: rateSnapshot.lastHeaders,
      })
    );
  }, 120_000);
});
