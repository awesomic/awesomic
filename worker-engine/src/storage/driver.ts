/**
 * Storage driver interface — uniform abstraction over local disk (v1) and
 * Spaces/S3 (v1.5). Every file-related route uses `getStorageDriver()` from
 * `./index.ts` rather than touching `Bun.file` or disk primitives directly
 * (AGENTS.md § Non-negotiable implementation rules new invariant, landed in T4.3 doc sync).
 *
 * FINAL-PLAN §3.2.1 is the authoritative shape. Keep this file type-only so
 * multiple drivers can swap in without circular imports.
 */

export type StorageBackendKind = "local" | "spaces";

export interface PutOptions {
  contentType: string;
  sizeBytes: number;
  /** Idempotency key — dedups retries of the same logical upload. */
  idempotencyKey?: string;
}

export interface PutResult {
  /** Opaque content hash or S3 ETag; used to verify byte-integrity at upload-complete. */
  etag: string;
}

export interface HeadResult {
  size: number;
  etag: string;
  contentType: string;
}

export interface Range {
  start: number;
  /** Inclusive end. Omit for "to end of stream". */
  end?: number;
}

export interface StorageDriver {
  readonly kind: StorageBackendKind;

  put(key: string, stream: ReadableStream, opts: PutOptions): Promise<PutResult>;

  getStream(key: string, range?: Range): Promise<ReadableStream>;

  head(key: string): Promise<HeadResult | null>;

  delete(key: string): Promise<void>;

  copy(srcKey: string, dstKey: string): Promise<void>;
}
