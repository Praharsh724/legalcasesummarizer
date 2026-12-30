import mammoth from "mammoth";
import PDFParser from "pdf2json";
import type { SupportedDocumentType } from "@/lib/documents/validation";

export interface ExtractedPage {
  pageNumber: number | null;
  text: string;
}

export interface ExtractedDocumentContent {
  fullText: string;
  pageCount: number | null;
  pages: ExtractedPage[];
}

function extractPdfPages(buffer: Buffer): Promise<ExtractedDocumentContent> {
  return new Promise((resolve, reject) => {
    const parser = new PDFParser(null, true);

    parser.on("pdfParser_dataError", (errData: { parserError?: Error } | Error) => {
      const err =
        errData instanceof Error
          ? errData
          : errData?.parserError ?? new Error("Failed to parse PDF document.");
      reject(err);
    });

    parser.on("pdfParser_dataReady", (pdfData: { Pages?: Array<{ Texts?: Array<{ R?: Array<{ T?: string }> }> }> }) => {
      const rawPages = pdfData?.Pages ?? [];
      const pages: ExtractedPage[] = rawPages.map((page, idx) => {
        const pageText = (page.Texts ?? [])
          .map((t) =>
            (t.R ?? [])
              .map((r) => {
                try {
                  return decodeURIComponent(r.T ?? "");
                } catch {
                  return r.T ?? "";
                }
              })
              .join("")
          )
          .join(" ")
          .replace(/\s+/g, " ")
          .trim();

        return {
          pageNumber: idx + 1,
          text: pageText,
        };
      });

      const fullText = pages
        .map((p) => p.text)
        .filter(Boolean)
        .join("\n\n");

      resolve({
        fullText,
        pageCount: pages.length,
        pages,
      });
    });

    const isolatedBuffer = Buffer.from(
      buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength)
    );
    parser.parseBuffer(isolatedBuffer);
  });
}

async function extractDocxText(buffer: Buffer): Promise<ExtractedDocumentContent> {
  const result = await mammoth.extractRawText({ buffer });
  const text = (result.value ?? "").trim();
  return {
    fullText: text,
    pageCount: null,
    pages: text ? [{ pageNumber: null, text }] : [],
  };
}

/**
 * Extracts text and page structure from validated PDF, DOCX, or DOC buffers.
 */
export async function extractDocumentText(params: {
  buffer: Buffer;
  detectedType: SupportedDocumentType;
}): Promise<ExtractedDocumentContent> {
  if (params.detectedType === "pdf") {
    return extractPdfPages(params.buffer);
  }

  if (params.detectedType === "docx") {
    return extractDocxText(params.buffer);
  }

  throw new Error(
    "Legacy binary .doc files require conversion to .docx or .pdf before text extraction."
  );
}
