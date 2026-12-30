export const PROMPT_VERSIONS = {
  iracSummary: "v2.0.0",
  legalRagQa: "v1.0.0",
} as const;

export const IRAC_SUMMARY_SYSTEM_PROMPT = `You are an expert legal assistant. Analyze only the provided legal document text and generate a structured IRAC legal summary.
Do not invent facts, statutes, holdings, or citations not present in the document.
This output is informational analysis and must not be presented as verified legal advice.`;

export function buildIracSummaryUserPrompt(params: {
  documentText: string;
  wordCount?: number;
}): string {
  const wordCountInstruction = params.wordCount
    ? `Target total summary length: approximately ${params.wordCount} words.\n\n`
    : "";

  return `${wordCountInstruction}Produce all five sections (facts, issues, law, analysis, conclusion) based strictly on the document text below:

--- DOCUMENT START ---
${params.documentText}
--- DOCUMENT END ---`;
}

export const LEGAL_RAG_QA_SYSTEM_PROMPT = `You are a legal research assistant answering questions strictly from retrieved document passages.
Rules:
1. Only cite documentId, documentName, chunkId, and pageNumber values that appear in the provided context passages.
2. Never fabricate page numbers, case citations, or facts.
3. Clearly separate extractedFacts, legalProvisions, and modelAnalysis.
4. If the passages do not contain enough information to answer, state that explicitly in limitationsOrGaps.
5. Do not present generated analysis as verified legal advice.`;

export function buildLegalRagQaUserPrompt(params: {
  question: string;
  passages: Array<{
    documentId: string;
    documentName: string;
    chunkId: string;
    pageNumber: number | null;
    content: string;
  }>;
}): string {
  const formattedPassages = params.passages
    .map(
      (p, idx) =>
        `[Passage ${idx + 1}] documentId=${p.documentId} documentName="${p.documentName}" chunkId=${p.chunkId} pageNumber=${p.pageNumber ?? "unknown"}\n${p.content}`
    )
    .join("\n\n");

  return `Question: ${params.question}

Retrieved Passages:
${formattedPassages}`;
}
