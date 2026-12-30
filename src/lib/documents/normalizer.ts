import type { RawExtractedPage } from "@/lib/documents/pdf-extractor";

export interface NormalizationStats {
  originalCharCount: number;
  normalizedCharCount: number;
  removedArtifactsCount: number;
  durationMs: number;
}

export interface NormalizedTextResult {
  originalText: string;
  normalizedText: string;
  stats: NormalizationStats;
}

export interface NormalizedPageResult {
  pageNumber: number;
  originalText: string;
  normalizedText: string;
  isEmptyPage: boolean;
  isScannedPage: boolean;
  removedArtifactsCount: number;
}

export interface NormalizedDocumentResult {
  pages: NormalizedPageResult[];
  fullOriginalText: string;
  fullNormalizedText: string;
  stats: NormalizationStats;
}

// Standalone page-number header/footer noise patterns (strictly full-line matches)
const PAGE_NOISE_PATTERNS = [
  /^page\s+\d+\s*(?:of\s+\d+)?$/i,
  /^-\s*\d+\s*-$/,
  /^\[\s*page\s+\d+\s*\]$/i,
  /^\d{1,4}$/,
];

function isStandalonePageNoise(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  return PAGE_NOISE_PATTERNS.some((pattern) => pattern.test(trimmed));
}

/**
 * Deterministically normalizes extracted legal text while strictly preserving
 * original wording, citations, statutory references, dates, section/paragraph
 * numbers, headings, and punctuation.
 */
export function normalizeLegalText(rawText: string): NormalizedTextResult {
  const startMs = Date.now();
  const originalText = rawText ?? "";
  let removedArtifactsCount = 0;

  if (!originalText) {
    return {
      originalText,
      normalizedText: "",
      stats: {
        originalCharCount: 0,
        normalizedCharCount: 0,
        removedArtifactsCount: 0,
        durationMs: Date.now() - startMs,
      },
    };
  }

  // 1. Strip invalid ASCII control characters while preserving \n, \r, and \t
  let text = originalText.replace(
    /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g,
    () => {
      removedArtifactsCount += 1;
      return "";
    }
  );

  // 2. Normalize CRLF / CR line endings to LF
  text = text.replace(/\r\n?/g, "\n");

  // 3. Remove zero-width / BOM artifacts
  text = text.replace(/[\u200B-\u200D\uFEFF]/g, () => {
    removedArtifactsCount += 1;
    return "";
  });

  // 4. Trim trailing/leading spaces per line & collapse repeated spaces/tabs
  const lines = text.split("\n").map((line) => line.replace(/[ \t]{2,}/g, " ").trim());

  // 5. Remove standalone page-number noise ONLY at the very top or bottom edge
  if (lines.length > 1 && isStandalonePageNoise(lines[0])) {
    lines.shift();
    removedArtifactsCount += 1;
  }
  if (lines.length > 1 && isStandalonePageNoise(lines[lines.length - 1])) {
    lines.pop();
    removedArtifactsCount += 1;
  }

  // 6. Rejoin soft-hyphenated line-wrap artifacts where next line starts lowercase
  const rejoined: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const current = lines[i];
    if (
      rejoined.length > 0 &&
      /[a-z]-\s*$/.test(rejoined[rejoined.length - 1]) &&
      /^[a-z]/.test(current)
    ) {
      rejoined[rejoined.length - 1] =
        rejoined[rejoined.length - 1].slice(0, -1) + current;
      removedArtifactsCount += 1;
    } else {
      rejoined.push(current);
    }
  }

  // 7. Collapse 3+ consecutive newlines into double newlines (paragraph boundary)
  const normalizedText = rejoined
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return {
    originalText,
    normalizedText,
    stats: {
      originalCharCount: originalText.length,
      normalizedCharCount: normalizedText.length,
      removedArtifactsCount,
      durationMs: Date.now() - startMs,
    },
  };
}

/**
 * Normalizes an array of extracted PDF pages while preserving page numbers
 * and original raw text for auditability.
 */
export function normalizeLegalPages(
  pages: RawExtractedPage[]
): NormalizedDocumentResult {
  const startMs = Date.now();
  let originalCharCount = 0;
  let normalizedCharCount = 0;
  let removedArtifactsCount = 0;

  const normalizedPages: NormalizedPageResult[] = pages.map((page) => {
    const res = normalizeLegalText(page.rawText);
    originalCharCount += res.stats.originalCharCount;
    normalizedCharCount += res.stats.normalizedCharCount;
    removedArtifactsCount += res.stats.removedArtifactsCount;

    return {
      pageNumber: page.pageNumber,
      originalText: page.rawText,
      normalizedText: res.normalizedText,
      isEmptyPage: page.isEmptyPage,
      isScannedPage: page.isScannedPage,
      removedArtifactsCount: res.stats.removedArtifactsCount,
    };
  });

  const fullOriginalText = normalizedPages
    .map((p) => p.originalText)
    .filter((t) => t.length > 0)
    .join("\n\n");

  const fullNormalizedText = normalizedPages
    .map((p) => p.normalizedText)
    .filter((t) => t.length > 0)
    .join("\n\n");

  return {
    pages: normalizedPages,
    fullOriginalText,
    fullNormalizedText,
    stats: {
      originalCharCount,
      normalizedCharCount,
      removedArtifactsCount,
      durationMs: Date.now() - startMs,
    },
  };
}
