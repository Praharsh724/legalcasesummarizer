import crypto from "crypto";
import path from "path";

export const MAX_DOCUMENT_BYTES = Number(
  process.env.MAX_DOCUMENT_BYTES ?? 10 * 1024 * 1024
); // 10 MB default

export type SupportedDocumentType = "pdf" | "docx" | "doc";

export interface ValidatedDocument {
  buffer: Buffer;
  fileName: string;
  mimeType: string;
  detectedType: SupportedDocumentType;
  byteSize: number;
  sha256Hash: string;
}

export class DocumentValidationError extends Error {
  public readonly code: string;
  public readonly statusCode = 400;

  constructor(message: string, code = "INVALID_DOCUMENT") {
    super(message);
    this.name = "DocumentValidationError";
    this.code = code;
  }
}

function detectMagicBytes(buffer: Buffer): SupportedDocumentType | null {
  if (buffer.length < 4) return null;

  // PDF: %PDF- anywhere within the first 1024 bytes (ISO 32000-1 allows leading BOM/whitespace)
  if (buffer.subarray(0, Math.min(buffer.length, 1024)).indexOf("%PDF-") !== -1) {
    return "pdf";
  }

  // DOCX (ZIP): PK\x03\x04
  if (
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    buffer[2] === 0x03 &&
    buffer[3] === 0x04
  ) {
    return "docx";
  }

  // Legacy DOC (OLE2 Compound Document): D0 CF 11 E0 A1 B1 1A E1
  if (
    buffer.length >= 8 &&
    buffer[0] === 0xd0 &&
    buffer[1] === 0xcf &&
    buffer[2] === 0x11 &&
    buffer[3] === 0xe0 &&
    buffer[4] === 0xa1 &&
    buffer[5] === 0xb1 &&
    buffer[6] === 0x1a &&
    buffer[7] === 0xe1
  ) {
    return "doc";
  }

  return null;
}

const CANONICAL_MIME: Record<SupportedDocumentType, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  doc: "application/msword",
};

const EXPECTED_EXTENSIONS: Record<SupportedDocumentType, string> = {
  pdf: ".pdf",
  docx: ".docx",
  doc: ".doc",
};

function sanitizeAndValidateFileName(rawFileName: string): string {
  const trimmed = rawFileName.trim();
  if (!trimmed) {
    throw new DocumentValidationError("File name is required.", "INVALID_FILENAME");
  }
  if (
    trimmed.includes("..") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0")
  ) {
    throw new DocumentValidationError(
      "Unsafe file name: path traversal characters are not allowed.",
      "UNSAFE_FILENAME"
    );
  }
  return trimmed.replace(/[^\w.\-() ]+/g, "_");
}

/**
 * Validates file name, extension, declared MIME (if provided), size, and
 * magic bytes, and computes SHA-256 hash for deduplication.
 */
export function validateDocumentBuffer(params: {
  buffer: Buffer;
  fileName: string;
  declaredMimeType?: string;
  maxBytes?: number;
  allowedTypes?: SupportedDocumentType[];
}): ValidatedDocument {
  const maxBytes = params.maxBytes ?? MAX_DOCUMENT_BYTES;
  const safeFileName = sanitizeAndValidateFileName(params.fileName);

  if (!params.buffer || params.buffer.length === 0) {
    throw new DocumentValidationError("Uploaded document is empty.", "EMPTY_DOCUMENT");
  }

  if (params.buffer.length > maxBytes) {
    throw new DocumentValidationError(
      `Document exceeds maximum allowed size of ${Math.round(maxBytes / (1024 * 1024))} MB.`,
      "DOCUMENT_TOO_LARGE"
    );
  }

  const detectedType = detectMagicBytes(params.buffer);
  if (!detectedType) {
    throw new DocumentValidationError(
      "Unsupported or corrupted file format. Only valid PDF, DOCX, and DOC files are accepted.",
      "UNSUPPORTED_FILE_SIGNATURE"
    );
  }

  if (params.allowedTypes && !params.allowedTypes.includes(detectedType)) {
    throw new DocumentValidationError(
      `File type "${detectedType}" is not permitted for this operation. Allowed: ${params.allowedTypes.join(", ")}.`,
      "DISALLOWED_FILE_TYPE"
    );
  }

  const ext = path.extname(safeFileName).toLowerCase();
  if (ext && ext !== EXPECTED_EXTENSIONS[detectedType]) {
    throw new DocumentValidationError(
      `File extension "${ext}" does not match detected file content (${detectedType}).`,
      "EXTENSION_MISMATCH"
    );
  }

  if (
    params.declaredMimeType &&
    params.declaredMimeType !== "application/octet-stream" &&
    params.declaredMimeType.toLowerCase() !== CANONICAL_MIME[detectedType]
  ) {
    throw new DocumentValidationError(
      `Declared MIME type "${params.declaredMimeType}" does not match detected file content.`,
      "MIME_MISMATCH"
    );
  }

  const sha256Hash = crypto.createHash("sha256").update(params.buffer).digest("hex");

  return {
    buffer: params.buffer,
    fileName: safeFileName,
    mimeType: CANONICAL_MIME[detectedType],
    detectedType,
    byteSize: params.buffer.length,
    sha256Hash,
  };
}

/**
 * Decodes a base64 Data URI (`data:<mime>;base64,<data>`) into a Buffer + declared MIME.
 */
export function parseDataUri(dataUri: string): { buffer: Buffer; mimeType: string } {
  const match = /^data:([^;,]+);base64,(.+)$/i.exec(dataUri.trim());
  if (!match) {
    throw new DocumentValidationError(
      "Invalid documentDataUri format. Expected base64 data URI.",
      "INVALID_DATA_URI"
    );
  }
  return {
    mimeType: match[1]!,
    buffer: Buffer.from(match[2]!, "base64"),
  };
}
