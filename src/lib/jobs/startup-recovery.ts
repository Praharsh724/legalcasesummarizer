import { getPrismaClient } from "@/lib/db/prisma";
import {
  recoverInterruptedAnalysisJobs,
  shutdownDurableAnalysisWorkers,
} from "@/lib/jobs/durable-analysis-runner";
import { PrismaDocumentChunkRepository } from "@/lib/repositories/document-chunk.repository";
import { PrismaDocumentRepository } from "@/lib/repositories/document.repository";
import { PrismaSummarizationJobRepository } from "@/lib/repositories/summarization-job.repository";
import { PrismaUsageEventRepository } from "@/lib/repositories/usage-event.repository";
import { UsageService } from "@/lib/services/usage.service";

export async function registerNodeInstrumentation(): Promise<void> {
  setImmediate(async () => {
    try {
      if (!process.env.DATABASE_URL?.trim()) return;
      const prisma = getPrismaClient();
      const jobRepository = new PrismaSummarizationJobRepository(prisma);
      await recoverInterruptedAnalysisJobs({
        findInterruptedJobs: (staleCutoff) =>
          jobRepository.findInterruptedJobs(staleCutoff),
        deps: {
          documentRepository: new PrismaDocumentRepository(prisma),
          jobRepository,
          chunkRepository: new PrismaDocumentChunkRepository(prisma),
          usageService: new UsageService(new PrismaUsageEventRepository(prisma)),
        },
      });
    } catch {
      // Startup recovery failure must never crash server boot
    }
  });

  const handleShutdown = () => {
    void shutdownDurableAnalysisWorkers(2000);
  };
  process.once("SIGTERM", handleShutdown);
  process.once("SIGINT", handleShutdown);
}
