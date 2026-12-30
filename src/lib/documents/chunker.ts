import type { ExtractedPage } from "@/lib/documents/extractor";

export interface DocumentChunkItem {
  chunkIndex: number;
  pageNumber: number | null;
  content: string;
  tokenCount: number;
  metadata: {
    pageNumber: number | null;
    charStart: number;
    charEnd: number;
  };
}

export interface ChunkingOptions {
  chunkSize?: number;
  chunkOverlap?: number;
}

/**
 * Estimates token count (~4 characters per token for English legal text).
 */
export function estimateTokenCount(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

/**
 * Splits extracted document pages into overlapping chunks while preserving
 * exact source page numbers and stable chunk ordering.
 */
export function chunkExtractedPages(
  pages: ExtractedPage[],
  options?: ChunkingOptions
): DocumentChunkItem[] {
  const chunkSize = Math.max(200, options?.chunkSize ?? 1200);
  const chunkOverlap = Math.max(0, Math.min(options?.chunkOverlap ?? 200, chunkSize - 50));

  const chunks: DocumentChunkItem[] = [];
  let chunkIndex = 0;

  for (const page of pages) {
    const cleanText = page.text.replace(/\s+/g, " ").trim();
    if (!cleanText) continue;

    let start = 0;
    while (start < cleanText.length) {
      let end = Math.min(start + chunkSize, cleanText.length);

      // Snap to nearest word boundary if not at end of page
      if (end < cleanText.length) {
        const lastSpace = cleanText.lastIndexOf(" ", end);
        if (lastSpace > start + Math.floor(chunkSize * 0.5)) {
          end = lastSpace;
        }
      }

      const slice = cleanText.slice(start, end).trim();
      if (slice.length > 0) {
        chunks.push({
          chunkIndex,
          pageNumber: page.pageNumber,
          content: slice,
          tokenCount: estimateTokenCount(slice),
          metadata: {
            pageNumber: page.pageNumber,
            charStart: start,
            charEnd: end,
          },
        });
        chunkIndex += 1;
      }

      if (end >= cleanText.length) break;
      start = Math.max(end - chunkOverlap, start + 1);
    }
  }

  return chunks;
}
