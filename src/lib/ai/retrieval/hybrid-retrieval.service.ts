import {
  getEmbeddingProvider,
  type EmbeddingProvider,
} from "@/lib/ai/embeddings/embedding-provider";
import { validateEmbeddingVector } from "@/lib/ai/embeddings/embedding.service";
import type { FilacSectionKey } from "@/lib/ai/schemas/filac-summary.schema";
import type {
  QueryIntent,
  RagCollectionType,
} from "@/lib/ai/schemas/hybrid-rag.schema";
import type { AIProviderAdapter } from "@/lib/ai/types";
import type {
  DocumentChunkRepository,
  SimilarChunkMatch,
} from "@/lib/repositories/types";

export interface RetrievedHybridPassage {
  sourceType: RagCollectionType;
  chunkId: string;
  documentId: string;
  documentName: string;
  pageNumber: number | null;
  paragraphNumber: number | null;
  sectionHeading: string | null;
  filacSection: FilacSectionKey | null;
  findingId: string | null;
  attribution: string | null;
  validationStatus: string | null;
  content: string;
  similarity: number;
}

export interface HybridRetrievalResult {
  intent: QueryIntent;
  filacPassages: RetrievedHybridPassage[];
  evidencePassages: RetrievedHybridPassage[];
  mergedPassages: RetrievedHybridPassage[];
  contextText: string;
  metrics: {
    filacLatencyMs: number;
    evidenceLatencyMs: number;
    totalLatencyMs: number;
    evidenceSearchTriggered: boolean;
  };
}

function toRecord(val: unknown): Record<string, unknown> {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {};
}

/**
 * Deterministic query understanding (zero extra LLM call) identifying target
 * FILAC sections and whether exact original judgment verification is needed.
 */
export function analyzeLegalQueryIntent(question: string): QueryIntent {
  const q = question.toLowerCase();
  const targetSections: FilacSectionKey[] = [];

  if (/\b(facts?|happen(?:ed)?|events?|dates?|background|who|when|where|alleg\w*)\b/.test(q)) {
    targetSections.push("FACTS");
  }
  if (/\b(issues?|questions?|disputes?|controvers\w*|whether)\b/.test(q)) {
    targetSections.push("ISSUES");
  }
  if (/\b(laws?|statutes?|sections?|articles?|acts?|codes?|precedents?|cases?|citations?|provisions?|rules?)\b/.test(q)) {
    targetSections.push("LAW");
  }
  if (/\b(reason\w*|apply|application|analy\w*|why|how did the court|hold|held|findings?|arguments?|reject\w*)\b/.test(q)) {
    targetSections.push("APPLICATION");
  }
  if (/\b(conclu\w*|outcomes?|decisions?|orders?|relief|dismiss\w*|allow\w*|dispose\w*|costs?|verdict)\b/.test(q)) {
    targetSections.push("CONCLUSION");
  }

  const needsExactWording =
    /\b(exact|verbatim|quote|wording|precise|text|paragraph|para)\b/.test(q);
  const needsDetailedReasoning =
    /\b(reason|why|how did|explain|rationale|distinguish|contradict|conflict)\b/.test(q);
  const needsCitationConfirmation =
    /\b(page|cite|citation|section|article|statute|precedent|authority)\b/.test(q);

  return {
    legalTopic: question.trim().slice(0, 120),
    targetSections,
    needsExactWording,
    needsDetailedReasoning,
    needsCitationConfirmation,
  };
}

function mapMatchToHybridPassage(
  match: SimilarChunkMatch,
  defaultType: RagCollectionType
): RetrievedHybridPassage {
  const meta = toRecord(match.metadata);
  const sourceType: RagCollectionType =
    meta.collectionType === "FILAC_KNOWLEDGE"
      ? "FILAC_KNOWLEDGE"
      : defaultType;
  const findingIds = Array.isArray(meta.findingIds)
    ? (meta.findingIds as string[])
    : [];

  return {
    sourceType,
    chunkId: match.chunkId,
    documentId: match.documentId,
    documentName: match.fileName,
    pageNumber: match.pageNumber,
    paragraphNumber:
      typeof meta.paragraphNumber === "number" ? meta.paragraphNumber : null,
    sectionHeading:
      typeof meta.sectionHeading === "string" ? meta.sectionHeading : null,
    filacSection:
      typeof meta.filacSection === "string"
        ? (meta.filacSection as FilacSectionKey)
        : null,
    findingId: findingIds[0] ?? null,
    attribution: typeof meta.attribution === "string" ? meta.attribution : null,
    validationStatus:
      typeof meta.validationStatus === "string" ? meta.validationStatus : null,
    content: match.content,
    similarity: match.similarity,
  };
}

export function buildBoundedHybridContext(
  passages: RetrievedHybridPassage[],
  maxChars = 12_000
): string {
  const blocks: string[] = [];
  let used = 0;

  for (const p of passages) {
    const locParts = [
      `sourceType=${p.sourceType}`,
      `chunkId=${p.chunkId}`,
      `documentId=${p.documentId}`,
      p.filacSection ? `filacSection=${p.filacSection}` : null,
      p.pageNumber !== null ? `pageNumber=${p.pageNumber}` : null,
      p.paragraphNumber !== null ? `paragraphNumber=${p.paragraphNumber}` : null,
      p.validationStatus ? `validationStatus=${p.validationStatus}` : null,
    ]
      .filter(Boolean)
      .join(" | ");

    const block = `[EVIDENCE_PASSAGE_START | ${locParts}]\n${p.content}\n[EVIDENCE_PASSAGE_END]`;
    if (blocks.length > 0 && used + block.length > maxChars) break;
    blocks.push(block);
    used += block.length + 2;
  }

  return blocks.join("\n\n");
}

/**
 * FILAC-first Hybrid Retrieval Orchestrator:
 * 1. Understands query intent deterministically.
 * 2. Searches FILAC_KNOWLEDGE first.
 * 3. Selectively retrieves ORIGINAL_EVIDENCE when exact wording, citations,
 *    detailed reasoning, low FILAC confidence, or conflicts are present.
 * 4. Merges, deduplicates, ranks, and constructs a bounded prompt context.
 */
export async function retrieveHybridLegalContext(params: {
  userId: string;
  question: string;
  documentIds?: string[];
  topKFilac?: number;
  topKEvidence?: number;
  minSimilarity?: number;
  chunkRepository: DocumentChunkRepository;
  providerAdapter?: AIProviderAdapter;
  embeddingProvider?: EmbeddingProvider;
}): Promise<HybridRetrievalResult> {
  const totalStart = Date.now();
  const cleanQuestion = params.question.trim();
  if (!cleanQuestion) {
    throw new Error("Question must not be empty.");
  }

  const intent = analyzeLegalQueryIntent(cleanQuestion);
  let queryVector: number[];
  let activeEmbeddingModel: string;

  if (params.embeddingProvider) {
    queryVector = await params.embeddingProvider.embedQuery(cleanQuestion);
    activeEmbeddingModel = params.embeddingProvider.modelName;
    validateEmbeddingVector(queryVector, params.embeddingProvider.dimensions);
  } else if (params.providerAdapter?.embedTexts) {
    const embRes = await params.providerAdapter.embedTexts([cleanQuestion]);
    queryVector = embRes.embeddings[0]!;
    activeEmbeddingModel = embRes.modelName;
    validateEmbeddingVector(queryVector, embRes.dimensions);
  } else {
    const embedder = getEmbeddingProvider();
    queryVector = await embedder.embedQuery(cleanQuestion);
    activeEmbeddingModel = embedder.modelName;
    validateEmbeddingVector(queryVector, embedder.dimensions);
  }

  const minSim = params.minSimilarity ?? 0.3;

  // Step 2: Primary FILAC retrieval
  const filacStart = Date.now();
  const targetSectionFilter =
    intent.targetSections.length === 1 ? intent.targetSections[0] : undefined;

  const rawFilac = await params.chunkRepository.similaritySearch({
    userId: params.userId,
    queryEmbedding: queryVector,
    embeddingModel: activeEmbeddingModel,
    topK: params.topKFilac ?? 4,
    minSimilarity: minSim,
    documentIds: params.documentIds,
    collectionType: "FILAC_KNOWLEDGE",
    filacSection: targetSectionFilter,
  });
  const filacLatencyMs = Date.now() - filacStart;

  const filacPassages = rawFilac.map((m) =>
    mapMatchToHybridPassage(m, "FILAC_KNOWLEDGE")
  );

  // Step 3: Selective Original Evidence retrieval
  const hasConflictOrWeakFilac =
    filacPassages.length < 2 ||
    (filacPassages[0]?.similarity ?? 0) < 0.55 ||
    filacPassages.some(
      (p) =>
        p.validationStatus === "CONFLICTED" ||
        p.validationStatus === "UNVERIFIED" ||
        p.validationStatus === "PARTIALLY_VERIFIED"
    );

  const shouldRetrieveEvidence =
    intent.needsExactWording ||
    intent.needsDetailedReasoning ||
    intent.needsCitationConfirmation ||
    hasConflictOrWeakFilac;

  let evidencePassages: RetrievedHybridPassage[] = [];
  let evidenceLatencyMs = 0;

  if (shouldRetrieveEvidence) {
    const evStart = Date.now();
    const rawEvidence = await params.chunkRepository.similaritySearch({
      userId: params.userId,
      queryEmbedding: queryVector,
      embeddingModel: activeEmbeddingModel,
      topK: params.topKEvidence ?? 5,
      minSimilarity: minSim,
      documentIds: params.documentIds,
      collectionType: "ORIGINAL_EVIDENCE",
    });
    evidenceLatencyMs = Date.now() - evStart;
    evidencePassages = rawEvidence.map((m) =>
      mapMatchToHybridPassage(m, "ORIGINAL_EVIDENCE")
    );
  }

  // Step 4 & 5: Merge, deduplicate, and rank (FILAC first, then original evidence)
  const seenIds = new Set<string>();
  const mergedPassages: RetrievedHybridPassage[] = [];

  for (const p of [...filacPassages, ...evidencePassages]) {
    if (seenIds.has(p.chunkId)) continue;
    seenIds.add(p.chunkId);
    mergedPassages.push(p);
  }

  mergedPassages.sort((a, b) => {
    const boostA = a.sourceType === "FILAC_KNOWLEDGE" ? 0.05 : 0;
    const boostB = b.sourceType === "FILAC_KNOWLEDGE" ? 0.05 : 0;
    return b.similarity + boostB - (a.similarity + boostA);
  });

  const contextText = buildBoundedHybridContext(mergedPassages);

  return {
    intent,
    filacPassages,
    evidencePassages,
    mergedPassages,
    contextText,
    metrics: {
      filacLatencyMs,
      evidenceLatencyMs,
      totalLatencyMs: Date.now() - totalStart,
      evidenceSearchTriggered: shouldRetrieveEvidence,
    },
  };
}
