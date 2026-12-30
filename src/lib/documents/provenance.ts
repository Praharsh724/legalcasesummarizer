import type { NormalizedPageResult } from "@/lib/documents/normalizer";
import type { LegalStructureCandidates } from "@/lib/documents/structure-detector";

export type ProvenanceExtractionStatus = "EXTRACTED" | "EMPTY" | "OCR_REQUIRED";

export interface ProvenanceUnit {
  documentId: string;
  pageNumber: number;
  paragraphNumber: number | null;
  sectionHeading: string | null;
  extractionOrder: number;
  originalText: string;
  normalizedText: string;
  extractionStatus: ProvenanceExtractionStatus;
}

const EXPLICIT_PARAGRAPH_PREFIX = /^\s*(?:\[(\d{1,4})\]|\((\d{1,4})\)|(\d{1,4})\.)\s+/;

function extractExplicitParagraphNumber(text: string): number | null {
  const match = text.match(EXPLICIT_PARAGRAPH_PREFIX);
  if (!match) return null;
  const raw = match[1] ?? match[2] ?? match[3];
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Builds deterministic source-provenance units preserving document ID, page
 * number, explicit paragraph numbers (never fabricated), nearest section heading,
 * extraction order, original text, and normalized text.
 */
export function buildSourceProvenance(params: {
  documentId: string;
  pages: NormalizedPageResult[];
  structure: LegalStructureCandidates;
}): ProvenanceUnit[] {
  const units: ProvenanceUnit[] = [];
  let extractionOrder = 0;
  let activeHeading: string | null = null;

  const headingByPage = new Map<number, string[]>();
  for (const h of params.structure.headings) {
    const list = headingByPage.get(h.pageNumber) ?? [];
    list.push(h.heading);
    headingByPage.set(h.pageNumber, list);
  }

  for (const page of params.pages) {
    const pageHeadings = headingByPage.get(page.pageNumber) ?? [];

    if (page.isEmptyPage || page.isScannedPage) {
      if (pageHeadings.length > 0) {
        activeHeading = pageHeadings[pageHeadings.length - 1];
      }
      units.push({
        documentId: params.documentId,
        pageNumber: page.pageNumber,
        paragraphNumber: null,
        sectionHeading: activeHeading,
        extractionOrder,
        originalText: page.originalText,
        normalizedText: page.normalizedText,
        extractionStatus: page.isEmptyPage ? "EMPTY" : "OCR_REQUIRED",
      });
      extractionOrder += 1;
      continue;
    }

    const rawParagraphs = page.originalText
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean);
    const normParagraphs = page.normalizedText
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean);

    // If paragraph split counts align, preserve paragraph-level provenance;
    // otherwise fall back safely to page-level provenance without fabricating boundaries.
    if (normParagraphs.length > 0 && rawParagraphs.length === normParagraphs.length) {
      for (let i = 0; i < normParagraphs.length; i += 1) {
        const normPara = normParagraphs[i];
        const origPara = rawParagraphs[i];

        const matchedHeading = pageHeadings.find(
          (h) => normPara.startsWith(h) || normPara.includes(h)
        );
        if (matchedHeading) {
          activeHeading = matchedHeading;
        }

        units.push({
          documentId: params.documentId,
          pageNumber: page.pageNumber,
          paragraphNumber: extractExplicitParagraphNumber(normPara),
          sectionHeading: activeHeading,
          extractionOrder,
          originalText: origPara,
          normalizedText: normPara,
          extractionStatus: "EXTRACTED",
        });
        extractionOrder += 1;
      }
    } else {
      if (pageHeadings.length > 0) {
        activeHeading = pageHeadings[0];
      }
      units.push({
        documentId: params.documentId,
        pageNumber: page.pageNumber,
        paragraphNumber: extractExplicitParagraphNumber(page.normalizedText),
        sectionHeading: activeHeading,
        extractionOrder,
        originalText: page.originalText,
        normalizedText: page.normalizedText,
        extractionStatus: "EXTRACTED",
      });
      extractionOrder += 1;
    }
  }

  return units;
}
