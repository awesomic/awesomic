/**
 * DigitalOcean Spaces storage driver.
 *
 * Bun's native S3 client owns the Blob-style file surface used for streaming
 * uploads/downloads/deletes. As of Bun 1.3.x it does not expose user metadata
 * on stat() or a first-class server-side copy API, so HEAD and CopyObject use a
 * minimal SigV4 request helper scoped to those missing S3 operations.
 */

import { createHash, createHmac } from "node:crypto";
import { posix } from "node:path";
import type { SpacesStorageConfig } from "@/shared/config.ts";
import type { HeadResult, PutOptions, PutResult, Range, StorageDriver } from "./driver.ts";

export type SpacesDriverConfig = Pick<
  SpacesStorageConfig,
  "endpoint" | "bucket" | "region" | "accessKeyId" | "secretAccessKey"
>;

export const SHA256_METADATA_NAME = "sha256";
export const SHA256_METADATA_HEADER = "x-amz-meta-sha256";
export const SPACES_PRIVATE_ACL = "private";
const S3_SERVICE = "s3";
const AWS4_REQUEST = "aws4_request";
const AWS4_ALGORITHM = "AWS4-HMAC-SHA256";
const EMPTY_BODY_SHA256 = createHash("sha256").update("").digest("hex");
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
/** Bun's fetch has no deadline. `copyObject` runs on every `put`, inside the
 *  workspace-sync transaction, so an unbounded round-trip pins a pooled
 *  PostgreSQL client and its row locks for as long as Spaces stays silent. */
export const SPACES_REQUEST_TIMEOUT_MS = 30_000;

export interface SpacesS3Writer {
  write(chunk: string | Uint8Array): number | undefined | Promise<number | undefined>;
  flush?(): void | Promise<void>;
  end(): void | Promise<void>;
  close?(): void | Promise<void>;
}

export interface SpacesS3File {
  writer(options?: Record<string, unknown>): SpacesS3Writer;
  slice(start?: number, end?: number): SpacesS3File;
  stream(): ReadableStream;
}

export interface SpacesS3Client {
  file(path: string, options?: Record<string, unknown>): SpacesS3File;
  delete(path: string): Promise<void>;
}

interface SpacesDriverDeps {
  client?: SpacesS3Client;
  request?: (request: Request) => Promise<Response>;
  now?: () => Date;
}

export class SpacesDriver implements StorageDriver {
  readonly kind = "spaces" as const;
  private readonly client: SpacesS3Client;
  private readonly request: (request: Request) => Promise<Response>;
  private readonly now: () => Date;
  private readonly endpoint: URL;

  constructor(
    private readonly config: SpacesDriverConfig,
    deps: SpacesDriverDeps = {},
  ) {
    this.endpoint = new URL(config.endpoint);
    this.endpoint.pathname = this.endpoint.pathname.replace(/\/+$/, "");
    this.client =
      deps.client ??
      (new Bun.S3Client({
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
        bucket: config.bucket,
        region: config.region,
        endpoint: config.endpoint,
      }) as unknown as SpacesS3Client);
    this.request =
      deps.request ?? ((request) => fetch(request, { signal: AbortSignal.timeout(SPACES_REQUEST_TIMEOUT_MS) }));
    this.now = deps.now ?? (() => new Date());
  }

  async put(key: string, stream: ReadableStream, opts: PutOptions): Promise<PutResult> {
    const safeKey = validateStorageKey(key);
    const hasher = createHash("sha256");
    const writer = this.client.file(safeKey).writer({
      acl: SPACES_PRIVATE_ACL,
      type: opts.contentType,
    });
    const reader = stream.getReader();
    const maxBytes = opts.sizeBytes > 0 ? opts.sizeBytes : Number.POSITIVE_INFINITY;
    let written = 0;
    let uploadCompleted = false;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
        const nextWritten = written + chunk.byteLength;
        if (nextWritten > maxBytes) {
          throw new Error(`upload exceeds declared size_bytes (${maxBytes})`);
        }
        written = nextWritten;
        hasher.update(chunk);
        await writer.write(chunk);
      }
      await writer.end();
      uploadCompleted = true;
      const etag = hasher.digest("hex");
      await this.copyObject({
        srcKey: safeKey,
        dstKey: safeKey,
        metadataDirective: "REPLACE",
        sha256: etag,
        contentType: opts.contentType,
      });
      return { etag };
    } catch (err) {
      if (!uploadCompleted) {
        try {
          await writer.close?.();
        } catch {}
      }
      await this.delete(safeKey).catch(() => undefined);
      throw err;
    } finally {
      reader.releaseLock();
    }
  }

  async getStream(key: string, range?: Range): Promise<ReadableStream> {
    const safeKey = validateStorageKey(key);
    const file = this.client.file(safeKey);
    if (range) {
      return file.slice(range.start, range.end !== undefined ? range.end + 1 : undefined).stream();
    }
    return file.stream();
  }

  async head(key: string): Promise<HeadResult | null> {
    const safeKey = validateStorageKey(key);
    const response = await this.signedRequest("HEAD", safeKey);
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Spaces HEAD failed for ${safeKey}: ${response.status} ${response.statusText}`);

    const size = Number.parseInt(response.headers.get("content-length") ?? "", 10);
    if (!Number.isFinite(size) || size < 0) {
      throw new Error(`Spaces HEAD missing valid content-length for ${safeKey}`);
    }
    const metadataSha = response.headers.get(SHA256_METADATA_HEADER)?.trim() ?? "";
    const etag = SHA256_HEX_RE.test(metadataSha) ? metadataSha.toLowerCase() : await this.hashRemoteObject(safeKey);
    return {
      size,
      etag,
      contentType: response.headers.get("content-type") ?? "application/octet-stream",
    };
  }

  async delete(key: string): Promise<void> {
    const safeKey = validateStorageKey(key);
    try {
      await this.client.delete(safeKey);
    } catch (err) {
      if (!isMissingS3ObjectError(err)) throw err;
    }
  }

  async copy(srcKey: string, dstKey: string): Promise<void> {
    const safeSrcKey = validateStorageKey(srcKey);
    const safeDstKey = validateStorageKey(dstKey);
    await this.copyObject({ srcKey: safeSrcKey, dstKey: safeDstKey, metadataDirective: "COPY" });
  }

  private async hashRemoteObject(key: string): Promise<string> {
    const hasher = createHash("sha256");
    const reader = (await this.getStream(key)).getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        hasher.update(value);
      }
    } finally {
      reader.releaseLock();
    }
    return hasher.digest("hex");
  }

  private async copyObject(input: {
    srcKey: string;
    dstKey: string;
    metadataDirective: "COPY" | "REPLACE";
    sha256?: string;
    contentType?: string;
  }): Promise<void> {
    const headers = new Headers({
      "x-amz-acl": SPACES_PRIVATE_ACL,
      "x-amz-copy-source": `/${encodePathSegments([this.config.bucket, ...input.srcKey.split("/")])}`,
      "x-amz-metadata-directive": input.metadataDirective,
    });
    if (input.metadataDirective === "REPLACE") {
      if (!input.sha256 || !input.contentType)
        throw new Error("Spaces metadata replacement requires sha256 and contentType");
      headers.set(SHA256_METADATA_HEADER, input.sha256);
      headers.set("content-type", input.contentType);
    }
    const response = await this.signedRequest("PUT", input.dstKey, headers);
    if (!response.ok) {
      throw new Error(
        `Spaces copy failed for ${input.srcKey} -> ${input.dstKey}: ${response.status} ${response.statusText}`,
      );
    }
  }

  private async signedRequest(method: "HEAD" | "PUT", key: string, inputHeaders = new Headers()): Promise<Response> {
    const url = this.objectUrl(key);
    const headers = new Headers(inputHeaders);
    const now = this.now();
    const amzDate = iso8601Basic(now);
    headers.set("host", url.host);
    headers.set("x-amz-date", amzDate);
    headers.set("x-amz-content-sha256", EMPTY_BODY_SHA256);

    const { authorization } = signS3Request({
      method,
      url,
      headers,
      region: this.config.region,
      accessKeyId: this.config.accessKeyId,
      secretAccessKey: this.config.secretAccessKey,
      amzDate,
      payloadHash: EMPTY_BODY_SHA256,
    });
    headers.set("authorization", authorization);
    return await this.request(new Request(url, { method, headers }));
  }

  private objectUrl(key: string): URL {
    const url = new URL(this.endpoint);
    const basePath = url.pathname.replace(/\/+$/, "");
    const objectPath = encodePathSegments([this.config.bucket, ...key.split("/")]);
    url.pathname = `${basePath}/${objectPath}`;
    return url;
  }
}

export function validateStorageKey(key: string): string {
  if (!key) throw new Error("invalid key: empty");
  if (key.includes("\0")) throw new Error("invalid key: null byte");
  if (key.startsWith("/")) throw new Error(`invalid key: ${key}`);
  if (key.split("/").includes("..")) throw new Error(`invalid key: ${key}`);
  const normalized = posix.normalize(key);
  if (normalized === "." || normalized.startsWith("../") || normalized === ".." || normalized.startsWith("/")) {
    throw new Error(`invalid key: ${key}`);
  }
  return normalized;
}

function signS3Request(input: {
  method: string;
  url: URL;
  headers: Headers;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  amzDate: string;
  payloadHash: string;
}): { authorization: string; signedHeaders: string } {
  const dateStamp = input.amzDate.slice(0, 8);
  const canonicalHeaders = canonicalizeHeaders(input.headers);
  const canonicalRequest = [
    input.method,
    input.url.pathname,
    input.url.searchParams.toString(),
    canonicalHeaders.headerBlock,
    canonicalHeaders.signedHeaders,
    input.payloadHash,
  ].join("\n");
  const credentialScope = `${dateStamp}/${input.region}/${S3_SERVICE}/${AWS4_REQUEST}`;
  const stringToSign = [
    AWS4_ALGORITHM,
    input.amzDate,
    credentialScope,
    createHash("sha256").update(canonicalRequest).digest("hex"),
  ].join("\n");
  const signature = hmacHex(signingKey(input.secretAccessKey, dateStamp, input.region), stringToSign);
  return {
    signedHeaders: canonicalHeaders.signedHeaders,
    authorization: `${AWS4_ALGORITHM} Credential=${input.accessKeyId}/${credentialScope}, SignedHeaders=${canonicalHeaders.signedHeaders}, Signature=${signature}`,
  };
}

function canonicalizeHeaders(headers: Headers): { headerBlock: string; signedHeaders: string } {
  const rawEntries: Array<[string, string]> = [];
  headers.forEach((value, name) => {
    rawEntries.push([name, value]);
  });
  const entries = rawEntries
    .map(([name, value]) => [name.toLowerCase(), value.trim().replace(/\s+/g, " ")] as const)
    .sort(([a], [b]) => a.localeCompare(b));
  return {
    headerBlock: `${entries.map(([name, value]) => `${name}:${value}`).join("\n")}\n`,
    signedHeaders: entries.map(([name]) => name).join(";"),
  };
}

function signingKey(secretAccessKey: string, dateStamp: string, region: string): Buffer {
  const kDate = hmacBuffer(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacBuffer(kDate, region);
  const kService = hmacBuffer(kRegion, S3_SERVICE);
  return hmacBuffer(kService, AWS4_REQUEST);
}

function hmacBuffer(key: string | Buffer, value: string): Buffer {
  return createHmac("sha256", key).update(value).digest();
}

function hmacHex(key: string | Buffer, value: string): string {
  return createHmac("sha256", key).update(value).digest("hex");
}

function iso8601Basic(date: Date): string {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, "");
}

function encodePathSegments(segments: string[]): string {
  return segments.map((segment) => encodeURIComponent(segment)).join("/");
}

function isMissingS3ObjectError(err: unknown): boolean {
  const record = err && typeof err === "object" ? (err as Record<string, unknown>) : {};
  return (
    record.status === 404 ||
    record.statusCode === 404 ||
    record.code === "NoSuchKey" ||
    record.code === "NotFound" ||
    (typeof record.message === "string" && /\b(404|NoSuchKey|NotFound)\b/.test(record.message))
  );
}
