import {
  buildDownloadUrl,
  type CHAT_ATTACHMENT_UPLOAD_PURPOSE,
  cancelChunkUpload,
  type ProjectFile,
  type UploadChunkAck,
  type UploadChunkStatus,
  uploadChunk,
  uploadChunkComplete,
  uploadChunkStatus,
  uploadInit,
} from "../api/files";
import { inferMimeType } from "../hooks/use-file-upload";
import { secureUuid } from "../utils/uuid";
import { SourceReadError } from "./project-files-errors";
import type { UploadFailureStage } from "./upload-failure-report";
import { assertUploadWithinLimit } from "./upload-limits";

export { CHAT_ATTACHMENT_UPLOAD_PURPOSE } from "../api/files";

/** Which step of `uploadFileToProject` an upload stopped at, and the ids that name the attempt. */
export interface UploadFailureTrace {
  stage: Extract<UploadFailureStage, "client_check" | "upload_init" | "chunk_put" | "complete" | "assembly">;
  /** The upload-init idempotency key: the worker reports the same attempt under it. */
  attemptId: string;
  fileId: string | null;
}

const failureTraces = new WeakMap<object, UploadFailureTrace>();

/** The step a rejection of `uploadFileToProject` came from, or null for any other error. */
export function uploadFailureTrace(error: unknown): UploadFailureTrace | null {
  return error !== null && typeof error === "object" ? (failureTraces.get(error) ?? null) : null;
}

/**
 * Shared sequential chunk coordinator: used by `useFileUpload` hook (with progress
 * wiring) AND by ad-hoc page-level uploaders that don't need a progress
 * ring (drop-to-create, folder `+` button, empty-canvas drop).
 *
 * All three callers previously inlined `file.type || "application/octet-stream"`
 * which the server allowlist rejects with 415 (Codex /review round-3,
 * 2026-04-22). This helper funnels them through `inferMimeType` so the
 * regression can't recur at a new callsite.
 */
export async function uploadFileToProject(
  projectId: string,
  file: File,
  opts?: {
    parentFolderId?: string | null;
    purpose?: typeof CHAT_ATTACHMENT_UPLOAD_PURPOSE;
    /** Upload privately into this direct message instead of the project. */
    privateChatId?: string;
    signal?: AbortSignal;
    onProgress?: (loaded: number, total: number) => void;
    onVerifying?: () => void;
    onRetryFrom?: (offset: number) => void;
  },
): Promise<ProjectFile> {
  const trace: UploadFailureTrace = { stage: "client_check", attemptId: secureUuid(), fileId: null };
  try {
    return await uploadTracedFile(projectId, file, trace, opts);
  } catch (error) {
    if (error !== null && typeof error === "object" && !failureTraces.has(error)) failureTraces.set(error, trace);
    throw error;
  }
}

async function uploadTracedFile(
  projectId: string,
  file: File,
  trace: UploadFailureTrace,
  opts: Parameters<typeof uploadFileToProject>[2],
): Promise<ProjectFile> {
  opts?.signal?.throwIfAborted();
  assertUploadWithinLimit(file);
  const mimeType = inferMimeType(file);
  if (!mimeType) {
    throw new Error(`unsupported_file_type: ${file.name} has no recognised extension`);
  }
  trace.stage = "upload_init";
  const init = await uploadInit(
    {
      ...(opts?.privateChatId ? { chatId: opts.privateChatId } : { projectId }),
      ...(opts?.parentFolderId != null ? { parentFolderId: opts.parentFolderId } : {}),
      ...(opts?.purpose ? { purpose: opts.purpose } : {}),
      name: file.name,
      mimeType,
      sizeBytes: file.size,
      idempotencyKey: trace.attemptId,
    },
    opts?.signal ? { signal: opts.signal } : undefined,
  );
  trace.fileId = init.fileId;
  trace.stage = "chunk_put";
  try {
    opts?.signal?.throwIfAborted();
    const plan = init.upload;
    if (!plan) throw new Error("upload_plan_missing");
    let acknowledged = plan.nextOffset;
    let index = plan.nextIndex;
    const chunkBytes = plan.chunkBytes;
    const report = (bytes: number) => opts?.onProgress?.(clampTransferProgress(bytes, file.size), file.size);
    let retries = 0;
    while (acknowledged < file.size) {
      opts?.signal?.throwIfAborted();
      const span = nextChunkSpan(acknowledged, file.size, chunkBytes);
      const chunk = file.slice(span.start, span.end);
      const digest = await sha256Blob(chunk);
      let ack: UploadChunkAck;
      try {
        ack = await uploadChunk(init.fileId, index, chunk, acknowledged, digest, opts?.signal, (loaded) =>
          report(loaded),
        );
      } catch (err) {
        // Server truth is the only retry baseline; a failed XHR may roll back at most one chunk.
        const status = await uploadChunkStatus(init.fileId, opts?.signal);
        acknowledged = status.nextOffset;
        index = status.nextIndex;
        report(acknowledged);
        opts?.onRetryFrom?.(acknowledged);
        if (!status.retryable || ++retries > 3) {
          throw Object.assign(err instanceof Error ? err : new Error(String(err)), { retryFrom: acknowledged });
        }
        const retryAfter =
          err instanceof Error && "retryAfterMs" in err
            ? Number((err as Error & { retryAfterMs?: number }).retryAfterMs)
            : 0;
        await abortableDelay(Math.max(250 * 2 ** (retries - 1), retryAfter || 0), opts?.signal);
        continue;
      }
      retries = 0;
      acknowledged = ack.nextOffset;
      index = ack.nextIndex;
      report(acknowledged);
    }
    trace.stage = "complete";
    await uploadChunkComplete(init.fileId, opts?.signal);
    trace.stage = "assembly";
    opts?.onVerifying?.();
    let statusFailures = 0;
    for (;;) {
      opts?.signal?.throwIfAborted();
      let status: UploadChunkStatus;
      try {
        status = await uploadChunkStatus(init.fileId, opts?.signal);
        statusFailures = 0;
      } catch (error) {
        statusFailures += 1;
        if (statusFailures > 3) throw error;
        await abortableDelay(500 * 2 ** (statusFailures - 1), opts?.signal);
        continue;
      }
      if (status.state === "ready" && status.file) {
        return status.file;
      }
      if (status.state === "ready") throw new Error("upload_ready_file_missing");
      if (["failed", "cancelled", "expired"].includes(status.state))
        throw new Error(status.errorCode ?? "upload_failed");
      await abortableDelay(500, opts?.signal);
    }
  } catch (error) {
    const settledFile = await settleAfterFailure(init.fileId);
    if (settledFile) return settledFile;
    throw error;
  }
}

async function settleAfterFailure(fileId: string): Promise<ProjectFile | undefined> {
  try {
    const status = await uploadChunkStatus(fileId, AbortSignal.timeout(1_000));
    if (status.state === "ready" && status.file) return status.file;
    if (["ready", "cancelled", "failed", "expired"].includes(status.state)) return undefined;
  } catch {
    // Continue to bounded cancellation below.
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await cancelChunkUpload(fileId, AbortSignal.timeout(1_000));
      break;
    } catch {
      if (attempt < 2) await abortableDelay(250 * 2 ** attempt);
    }
  }
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      const status = await uploadChunkStatus(fileId, AbortSignal.timeout(1_000));
      if (status.state === "ready" && status.file) return status.file;
      if (["ready", "cancelled", "failed", "expired"].includes(status.state)) return undefined;
    } catch {
      // Continue the bounded reconciliation loop.
    }
    if (attempt < 5) await abortableDelay(250);
  }
  return undefined;
}

export function clampTransferProgress(bytes: number, total: number): number {
  return total > 0 ? Math.max(0, Math.min(bytes, Math.floor(total * 0.99))) : 0;
}

export function nextChunkSpan(offset: number, total: number, chunkBytes: number): { start: number; end: number } {
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(total) ||
    !Number.isSafeInteger(chunkBytes) ||
    offset < 0 ||
    total < offset ||
    chunkBytes <= 0
  )
    throw new Error("invalid_chunk_span");
  return { start: offset, end: Math.min(total, offset + chunkBytes) };
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function sha256Blob(blob: Blob): Promise<string> {
  return sha256Bytes(new Uint8Array(await blob.arrayBuffer()));
}

const SHA256_ROUND_CONSTANTS = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
]);

function rotateRight(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

function wordAt(words: Uint32Array, index: number): number {
  return words[index] ?? 0;
}

function portableSha256(bytes: Uint8Array): string {
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const bitLengthHigh = Math.floor(bytes.length / 0x20000000);
  const bitLengthLow = (bytes.length * 8) >>> 0;
  const lengthOffset = paddedLength - 8;
  const view = new DataView(padded.buffer);
  view.setUint32(lengthOffset, bitLengthHigh);
  view.setUint32(lengthOffset + 4, bitLengthLow);

  const hash = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const words = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let index = 0; index < 16; index += 1) words[index] = view.getUint32(offset + index * 4);
    for (let index = 16; index < 64; index += 1) {
      const word15 = wordAt(words, index - 15);
      const word2 = wordAt(words, index - 2);
      const sigma0 = rotateRight(word15, 7) ^ rotateRight(word15, 18) ^ (word15 >>> 3);
      const sigma1 = rotateRight(word2, 17) ^ rotateRight(word2, 19) ^ (word2 >>> 10);
      words[index] = (wordAt(words, index - 16) + sigma0 + wordAt(words, index - 7) + sigma1) >>> 0;
    }

    let a = wordAt(hash, 0);
    let b = wordAt(hash, 1);
    let c = wordAt(hash, 2);
    let d = wordAt(hash, 3);
    let e = wordAt(hash, 4);
    let f = wordAt(hash, 5);
    let g = wordAt(hash, 6);
    let h = wordAt(hash, 7);
    for (let index = 0; index < 64; index += 1) {
      const sum1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
      const choice = (e & f) ^ (~e & g);
      const temp1 = (h + sum1 + choice + wordAt(SHA256_ROUND_CONSTANTS, index) + wordAt(words, index)) >>> 0;
      const sum0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (sum0 + majority) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    hash[0] = (wordAt(hash, 0) + a) >>> 0;
    hash[1] = (wordAt(hash, 1) + b) >>> 0;
    hash[2] = (wordAt(hash, 2) + c) >>> 0;
    hash[3] = (wordAt(hash, 3) + d) >>> 0;
    hash[4] = (wordAt(hash, 4) + e) >>> 0;
    hash[5] = (wordAt(hash, 5) + f) >>> 0;
    hash[6] = (wordAt(hash, 6) + g) >>> 0;
    hash[7] = (wordAt(hash, 7) + h) >>> 0;
  }
  return Array.from(hash, (word) => word.toString(16).padStart(8, "0")).join("");
}

export async function sha256Bytes(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return portableSha256(bytes);
  const ownedBytes = Uint8Array.from(bytes);
  const digest = await subtle.digest("SHA-256", ownedBytes.buffer);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Copy an existing file into another folder (or project root) without a backend
 * copy endpoint: download the source bytes (the download URL embeds the bearer
 * token) and re-upload them as a new file via the same chunk coordinator.
 * The copy lands as a plain `file` — generation/link linkage is not carried
 * over. Requires `file.storagePath` (downloadable bytes).
 */
const COPY_DOWNLOAD_TIMEOUT_MS = 60_000;

export async function copyFileToFolder(
  projectId: string,
  file: ProjectFile,
  targetFolderId: string | null,
): Promise<ProjectFile> {
  // Time-box the download so a hung/slow source can't block the whole
  // duplicate/paste/copy-folder operation indefinitely.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), COPY_DOWNLOAD_TIMEOUT_MS);
  let blob: Blob;
  try {
    const res = await fetch(buildDownloadUrl(file.id), { signal: controller.signal });
    if (!res.ok) throw new SourceReadError(res.status);
    blob = await res.blob();
  } finally {
    clearTimeout(timer);
  }
  const upload = new File([blob], file.name, {
    type: file.mimeType ?? blob.type ?? "application/octet-stream",
  });
  return uploadFileToProject(projectId, upload, { parentFolderId: targetFolderId });
}
