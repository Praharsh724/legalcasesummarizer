export class StorageError extends Error {
  public readonly code: string;
  public readonly statusCode: number;

  constructor(message: string, code = "STORAGE_ERROR", statusCode = 502) {
    super(message);
    this.name = "StorageError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface DocumentStorageAdapter {
  isConfigured(): boolean;
  uploadPrivateBuffer(params: {
    storagePath: string;
    buffer: Buffer;
    mimeType: string;
  }): Promise<void>;
  downloadPrivateBuffer(storagePath: string): Promise<Buffer>;
  getSignedDownloadUrl(params: {
    storagePath: string;
    expiresInSeconds?: number;
  }): Promise<string>;
  deleteObject(storagePath: string): Promise<void>;
}
