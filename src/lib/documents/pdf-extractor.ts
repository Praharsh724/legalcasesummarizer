import PDFParser from "pdf2json";
import { MAX_DOCUMENT_BYTES } from "@/lib/documents/validation";

export const DEFAULT_MAX_PDF_PAGES = Number(
  process.env.MAX_PDF_PAGES ?? 500
);
export const DEFAULT_EXTRACTION_TIMEOUT_MS = Number(
  process.env.PDF_EXTRACTION_TIMEOUT_MS ?? 60_000
);

export type PdfExtractionErrorCode =
  | "EMPTY_PDF"
  | "CORRUPTED_PDF"
  | "ENCRYPTED_PDF"
  | "SIZE_LIMIT_EXCEEDED"
  | "PAGE_LIMIT_EXCEEDED"
  | "EXTRACTION_TIMEOUT"
  | "EXTRACTION_CANCELLED";

export class PdfExtractionError extends Error {
  public readonly code: PdfExtractionErrorCode;
  public readonly statusCode: number;

  constructor(
    message: string,
    code: PdfExtractionErrorCode,
    statusCode = 422
  ) {
    super(message);
    this.name = "PdfExtractionError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface PdfDocumentMetadata {
  title: string | null;
  author: string | null;
  subject: string | null;
  creator: string | null;
  producer: string | null;
  creationDate: string | null;
}

export interface RawExtractedPage {
  pageNumber: number;
  rawText: string;
  charCount: number;
  isEmptyPage: boolean;
  isScannedPage: boolean;
}

export interface PdfExtractionOptions {
  maxBytes?: number;
  maxPages?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface DetailedPdfExtractionResult {
  pages: RawExtractedPage[];
  fullRawText: string;
  pageCount: number;
  emptyPageCount: number;
  scannedPageCount: number;
  ocrRequired: boolean;
  metadata: PdfDocumentMetadata;
  durationMs: number;
  memoryDeltaBytes: number;
}

interface Pdf2JsonTextItem {
  x?: number;
  y?: number;
  R?: Array<{ T?: string }>;
}

interface Pdf2JsonPage {
  Texts?: Pdf2JsonTextItem[];
}

interface Pdf2JsonData {
  Meta?: Record<string, unknown>;
  Pages?: Pdf2JsonPage[];
}

function decodePdfToken(token: string): string {
  try {
    return decodeURIComponent(token);
  } catch {
    return token;
  }
}

/**
 * Reconstructs lines and paragraph boundaries on a single PDF page using
 * pdf2json (x, y) coordinates instead of flattening all text into one line.
 */
function reconstructPageText(page: Pdf2JsonPage): string {
  const items = page.Texts ?? [];
  if (items.length === 0) return "";

  const sorted = [...items].sort((a, b) => {
    const ay = a.y ?? 0;
    const by = b.y ?? 0;
    if (Math.abs(ay - by) > 0.35) return ay - by;
    return (a.x ?? 0) - (b.x ?? 0);
  });

  const lines: Array<{ y: number; text: string }> = [];
  let currentY: number | null = null;
  let currentTokens: string[] = [];

  for (const item of sorted) {
    const token = (item.R ?? [])
      .map((r) => decodePdfToken(r.T ?? ""))
      .join("");
    if (!token) continue;

    const itemY = item.y ?? 0;
    if (currentY === null || Math.abs(itemY - currentY) <= 0.35) {
      currentTokens.push(token);
      if (currentY === null) currentY = itemY;
    } else {
      lines.push({ y: currentY, text: currentTokens.join(" ").trim() });
      currentY = itemY;
      currentTokens = [token];
    }
  }

  if (currentY !== null && currentTokens.length > 0) {
    lines.push({ y: currentY, text: currentTokens.join(" ").trim() });
  }

  const nonEmptyLines = lines.filter((l) => l.text.length > 0);
  if (nonEmptyLines.length === 0) return "";

  const parts: string[] = [nonEmptyLines[0].text];
  for (let i = 1; i < nonEmptyLines.length; i += 1) {
    const prev = nonEmptyLines[i - 1];
    const curr = nonEmptyLines[i];
    const yGap = curr.y - prev.y;
    // A vertical gap >= 1.65 pdf2json units typically indicates a paragraph break
    parts.push(yGap >= 1.65 ? `\n\n${curr.text}` : `\n${curr.text}`);
  }

  return parts.join("").trim();
}

function hasPdfMagicBytes(buffer: Buffer): boolean {
  return (
    buffer.length >= 5 &&
    buffer.subarray(0, Math.min(buffer.length, 1024)).indexOf("%PDF-") !== -1
  );
}

function detectEncryptedPdfMarker(buffer: Buffer): boolean {
  const sample = buffer.subarray(0, Math.min(buffer.length, 262_144)).toString("latin1");
  const tail =
    buffer.length > 262_144
      ? buffer.subarray(buffer.length - 131_072).toString("latin1")
      : "";
  return /\/Encrypt\b/.test(sample) || /\/Encrypt\b/.test(tail);
}

function extractMetadata(meta?: Record<string, unknown>): PdfDocumentMetadata {
  const str = (key: string): string | null => {
    const val = meta?.[key];
    return typeof val === "string" && val.trim().length > 0 ? val.trim() : null;
  };
  return {
    title: str("Title"),
    author: str("Author"),
    subject: str("Subject"),
    creator: str("Creator"),
    producer: str("Producer"),
    creationDate: str("CreationDate"),
  };
}

/**
 * Deterministically extracts page-by-page text and metadata from a PDF buffer
 * with bounded size, page limits, timeout, and cancellation support.
 */
export async function extractPdfDetailed(
  buffer: Buffer,
  options?: PdfExtractionOptions
): Promise<DetailedPdfExtractionResult> {
  const maxBytes = options?.maxBytes ?? MAX_DOCUMENT_BYTES;
  const maxPages = options?.maxPages ?? DEFAULT_MAX_PDF_PAGES;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_EXTRACTION_TIMEOUT_MS;
  const signal = options?.signal;

  if (signal?.aborted) {
    throw new PdfExtractionError(
      "PDF extraction was cancelled before starting.",
      "EXTRACTION_CANCELLED",
      499
    );
  }

  if (!buffer || buffer.length === 0) {
    throw new PdfExtractionError(
      "Cannot extract text from an empty PDF buffer.",
      "EMPTY_PDF",
      400
    );
  }

  if (buffer.length > maxBytes) {
    throw new PdfExtractionError(
      `PDF exceeds maximum extraction size of ${Math.round(maxBytes / (1024 * 1024))} MB.`,
      "SIZE_LIMIT_EXCEEDED",
      413
    );
  }

  if (!hasPdfMagicBytes(buffer)) {
    throw new PdfExtractionError(
      "Invalid or corrupted PDF: missing %PDF- header.",
      "CORRUPTED_PDF",
      422
    );
  }

  if (detectEncryptedPdfMarker(buffer)) {
    throw new PdfExtractionError(
      "Encrypted or password-protected PDFs are not supported without decryption.",
      "ENCRYPTED_PDF",
      422
    );
  }

  const startMs = Date.now();
  const startMem = process.memoryUsage().heapUsed;

  const pdfData = await new Promise<Pdf2JsonData>((resolve, reject) => {
    let settled = false;
    const parser = new PDFParser(null, true);

    const cleanup = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      parser.removeAllListeners();
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      fail(
        new PdfExtractionError(
          "PDF extraction was cancelled.",
          "EXTRACTION_CANCELLED",
          499
        )
      );
    };

    const timer = setTimeout(() => {
      fail(
        new PdfExtractionError(
          `PDF extraction timed out after ${timeoutMs} ms.`,
          "EXTRACTION_TIMEOUT",
          504
        )
      );
    }, timeoutMs);

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    parser.on(
      "pdfParser_dataError",
      (errData: { parserError?: Error } | Error) => {
        const rawErr =
          errData instanceof Error
            ? errData
            : errData?.parserError ?? new Error("Failed to parse PDF document.");
        const errMsg =
          typeof rawErr?.message === "string" && rawErr.message.length > 0
            ? rawErr.message
            : typeof rawErr === "string"
            ? rawErr
            : "Failed to parse PDF document.";
        const msg = errMsg.toLowerCase();
        if (msg.includes("encrypt") || msg.includes("password")) {
          fail(
            new PdfExtractionError(
              "Encrypted or password-protected PDFs cannot be extracted.",
              "ENCRYPTED_PDF",
              422
            )
          );
          return;
        }
        fail(
          new PdfExtractionError(
            `Malformed or corrupted PDF: ${errMsg}`,
            "CORRUPTED_PDF",
            422
          )
        );
      }
    );

    parser.on("pdfParser_dataReady", (data: Pdf2JsonData) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(data);
    });

    try {
      // Normalize leading bytes before %PDF- and trailing bytes after %%EOF so
      // pdf2json's startxref scanner and Buffer slab handling work reliably.
      const headerOffset = buffer
        .subarray(0, Math.min(buffer.length, 1024))
        .indexOf("%PDF-");
      let normalizedSlice = headerOffset > 0 ? buffer.subarray(headerOffset) : buffer;
      const eofIdx = normalizedSlice.lastIndexOf("%%EOF");
      if (eofIdx !== -1 && eofIdx + 5 < normalizedSlice.length) {
        normalizedSlice = normalizedSlice.subarray(0, eofIdx + 5);
      }

      const isolatedBuffer = Buffer.from(
        normalizedSlice.buffer.slice(
          normalizedSlice.byteOffset,
          normalizedSlice.byteOffset + normalizedSlice.byteLength
        )
      );
      parser.parseBuffer(isolatedBuffer);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Unknown parser failure";
      fail(
        new PdfExtractionError(
          `Malformed or corrupted PDF: ${msg}`,
          "CORRUPTED_PDF",
          422
        )
      );
    }
  });

  const rawPages = pdfData?.Pages ?? [];
  if (rawPages.length === 0) {
    throw new PdfExtractionError(
      "PDF contains zero pages.",
      "EMPTY_PDF",
      422
    );
  }

  if (rawPages.length > maxPages) {
    throw new PdfExtractionError(
      `PDF has ${rawPages.length} pages, exceeding the limit of ${maxPages} pages.`,
      "PAGE_LIMIT_EXCEEDED",
      413
    );
  }

  const pages: RawExtractedPage[] = [];
  let emptyPageCount = 0;
  let scannedPageCount = 0;

  for (let idx = 0; idx < rawPages.length; idx += 1) {
    if (signal?.aborted) {
      throw new PdfExtractionError(
        "PDF extraction was cancelled during page processing.",
        "EXTRACTION_CANCELLED",
        499
      );
    }

    const rawText = reconstructPageText(rawPages[idx]);
    const nonWsLength = rawText.replace(/\s+/g, "").length;
    const isEmptyPage = nonWsLength === 0;
    const isScannedPage = nonWsLength < 20;

    if (isEmptyPage) emptyPageCount += 1;
    if (isScannedPage) scannedPageCount += 1;

    pages.push({
      pageNumber: idx + 1,
      rawText,
      charCount: rawText.length,
      isEmptyPage,
      isScannedPage,
    });
  }

  const pageCount = pages.length;
  const fullRawText = pages
    .map((p) => p.rawText)
    .filter((t) => t.length > 0)
    .join("\n\n");

  // Flag OCR required when all pages lack extractable text or >50% appear scanned
  const ocrRequired =
    fullRawText.trim().length === 0 || scannedPageCount > pageCount / 2;

  const durationMs = Date.now() - startMs;
  const memoryDeltaBytes = Math.max(0, process.memoryUsage().heapUsed - startMem);

  return {
    pages,
    fullRawText,
    pageCount,
    emptyPageCount,
    scannedPageCount,
    ocrRequired,
    metadata: extractMetadata(pdfData?.Meta),
    durationMs,
    memoryDeltaBytes,
  };
}
