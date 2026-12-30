import crypto from "node:crypto";
import dotenv from "dotenv";
dotenv.config({ path: ".env.local", override: true });

import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@prisma/client";
import { z } from "zod";
import { OpenAICompatibleProvider } from "@/lib/ai/providers/openai-compatible.provider";
import {
  ensureDurableAIUsageSinkRegistered,
  flushDurableAIUsageWrites,
} from "@/lib/ai/telemetry/postgres-usage-sink";
import { PrismaAIUsageAttemptRepository } from "@/lib/repositories/ai-usage-attempt.repository";
import { PrismaDocumentRepository } from "@/lib/repositories/document.repository";

const canRunLiveDb = Boolean(process.env.DATABASE_URL);
const SimpleSchema = z.object({ ok: z.boolean() });

describe.skipIf(!canRunLiveDb)(
  "Phase 6.3A.2.2 Live PostgreSQL Durable Telemetry Integration",
  () => {
    const prisma = new PrismaClient();
    const repo = new PrismaAIUsageAttemptRepository(prisma);
    const docRepo = new PrismaDocumentRepository(prisma);
    const createdUserIds: string[] = [];
    const createdOperationIds: string[] = [];
    const originalFetch = global.fetch;

    afterEach(() => {
      global.fetch = originalFetch;
      vi.restoreAllMocks();
    });

    afterAll(async () => {
      for (const opId of createdOperationIds) {
        await prisma.$executeRaw`
          DELETE FROM public.ai_usage_attempts WHERE operation_id = ${opId}::uuid
        `;
      }
      for (const uid of createdUserIds) {
        await prisma.$executeRaw`
          DELETE FROM public.users WHERE id = ${uid}::uuid
        `;
      }
      await prisma.$disconnect();
    });

    it("durably persists 429 retry + 200 recovery, 5xx, timeout, missing tokens, duplicate request_id, and enforces user isolation", async () => {
      ensureDurableAIUsageSinkRegistered();

      const runId = Date.now();
      const ownerRows = await prisma.$queryRaw<Array<{ id: string }>>`
        INSERT INTO public.users (firebase_uid, email)
        VALUES (${`tel-owner-${runId}`}, ${`tel-owner-${runId}@example.com`})
        RETURNING id::text
      `;
      const ownerId = ownerRows[0]!.id;
      createdUserIds.push(ownerId);

      const otherRows = await prisma.$queryRaw<Array<{ id: string }>>`
        INSERT INTO public.users (firebase_uid, email)
        VALUES (${`tel-other-${runId}`}, ${`tel-other-${runId}@example.com`})
        RETURNING id::text
      `;
      const otherUserId = otherRows[0]!.id;
      createdUserIds.push(otherUserId);

      const doc = await docRepo.create({
        userId: ownerId,
        fileName: "telemetry-test.pdf",
        mimeType: "application/pdf",
        byteSize: 512,
        sha256Hash: `tel-${runId}`.padEnd(64, "0").slice(0, 64),
        storagePath: `${ownerId}/telemetry-test.pdf`,
      });

      const opRetryId = crypto.randomUUID();
      createdOperationIds.push(opRetryId);

      // 1. Mocked Groq fetch: 429 -> 503 -> 200 (zero live Groq traffic)
      global.fetch = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ error: { message: "Rate limit" } }), {
            status: 429,
            headers: { "Retry-After": "0" },
          })
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ error: { message: "Service unavailable" } }), {
            status: 503,
            headers: { "Retry-After": "0" },
          })
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              choices: [
                {
                  finish_reason: "stop",
                  message: { content: JSON.stringify({ ok: true }) },
                },
              ],
              usage: { prompt_tokens: 77, completion_tokens: 23 },
            }),
            { status: 200 }
          )
        ) as typeof fetch;

      process.env.GROQ_API_KEY = process.env.GROQ_API_KEY || "gsk_mock_for_db_test";
      const provider = new OpenAICompatibleProvider("groq");
      const res = await provider.generateStructured({
        systemPrompt: "Sys",
        userPrompt: "User",
        schema: SimpleSchema,
        options: {
          maxRetries: 2,
          telemetry: {
            operationId: opRetryId,
            userId: ownerId,
            documentId: doc.id,
            processingStage: "filac_application",
          },
        },
      });
      expect(res.data.ok).toBe(true);

      // 2. Timeout + missing-token test
      const opTimeoutId = crypto.randomUUID();
      createdOperationIds.push(opTimeoutId);
      const abortErr = new Error("Aborted");
      abortErr.name = "AbortError";
      global.fetch = vi.fn().mockRejectedValueOnce(abortErr) as typeof fetch;

      await expect(
        provider.generateStructured({
          systemPrompt: "Sys",
          userPrompt: "User",
          schema: SimpleSchema,
          options: {
            maxRetries: 0,
            telemetry: {
              operationId: opTimeoutId,
              userId: ownerId,
              documentId: doc.id,
              processingStage: "case_qa",
            },
          },
        })
      ).rejects.toThrow();

      await flushDurableAIUsageWrites();

      // Verify restart durability via a fresh PrismaClient instance
      const freshPrisma = new PrismaClient();
      const freshRepo = new PrismaAIUsageAttemptRepository(freshPrisma);

      try {
        const retryAttempts = await freshRepo.listByOperationForUser({
          operationId: opRetryId,
          userId: ownerId,
        });
        expect(retryAttempts).toHaveLength(3);
        expect(retryAttempts[0]).toMatchObject({
          attemptNumber: 1,
          httpStatus: 429,
          success: false,
          tokenSource: "missing",
          errorCategory: "AI_RATE_LIMITED",
        });
        expect(retryAttempts[1]).toMatchObject({
          attemptNumber: 2,
          httpStatus: 503,
          success: false,
          tokenSource: "missing",
          errorCategory: "AI_PROVIDER_ERROR",
        });
        expect(retryAttempts[2]).toMatchObject({
          attemptNumber: 3,
          httpStatus: 200,
          success: true,
          tokensIn: 77,
          tokensOut: 23,
          tokenSource: "provider",
        });

        // Duplicate request_id must be rejected idempotently
        const dupInserted = await freshRepo.recordAttempt({
          requestId: retryAttempts[2]!.requestId,
          operationId: opRetryId,
          userId: ownerId,
          documentId: doc.id,
          processingStage: "filac_application",
          provider: "groq",
          model: "openai/gpt-oss-120b",
          attemptNumber: 3,
          httpStatus: 200,
          inputTokens: 999,
          outputTokens: 999,
          totalTokens: 1998,
          tokenSource: "provider",
          durationMs: 1,
          success: true,
          errorCategory: null,
          timestamp: new Date().toISOString(),
        });
        expect(dupInserted).toBe(false);

        const timeoutAttempts = await freshRepo.listByOperationForUser({
          operationId: opTimeoutId,
          userId: ownerId,
        });
        expect(timeoutAttempts).toHaveLength(1);
        expect(timeoutAttempts[0]).toMatchObject({
          httpStatus: null,
          success: false,
          errorCategory: "AI_TIMEOUT",
          tokenSource: "missing",
        });

        // Cross-user isolation
        const otherRowsRead = await freshRepo.listByUser({ userId: otherUserId });
        expect(otherRowsRead).toHaveLength(0);

        const summary = await freshRepo.summarizeForUser({ userId: ownerId });
        expect(summary).toEqual({
          totalAttempts: 4,
          successfulAttempts: 1,
          failedAttempts: 3,
          totalTokensIn: 77,
          totalTokensOut: 23,
        });
      } finally {
        await freshPrisma.$disconnect();
      }
    }, 30_000);
  }
);
