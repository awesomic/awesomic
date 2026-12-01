import { MAX_SANDBOX_WRITE_BATCH_BYTES } from "@/runtime/runtime-wire.ts";
import { runInLanes } from "@/shared/run-in-lanes.ts";
import type { SandboxHandle, SandboxWriteFile } from "./backend.ts";
import type { WorkspaceBridgeFailedPath } from "./file-bridge.ts";

/** Max payload per backend batch write; larger individual files still ride alone. */
export { MAX_SANDBOX_WRITE_BATCH_BYTES };

/**
 * Batch writes kept in flight at once. The bridge moves hundreds of megabytes
 * per persistent restore and every chunk is an independent remote round trip,
 * so serialising them pinned throughput to one round-trip latency at a time.
 * Chunk payloads are already resident in memory before the first write, so
 * overlapping them adds round trips, not buffers.
 */
export const SANDBOX_WRITE_BATCH_CONCURRENCY = 6;

/** Single-file operations kept in flight for runners too old to batch them. */
export const SANDBOX_SINGLE_WRITE_CONCURRENCY = 8;

/**
 * Directory creations kept in flight at once. Every backend maps
 * `mkdir(recursive: true)` onto `mkdir -p` semantics, so two concurrent
 * creations of a shared parent are a benign collision rather than a race.
 */
export const SANDBOX_MKDIR_CONCURRENCY = 8;

/** Keep one batched mkdir argv comfortably below Linux's ARG_MAX ceiling. */
export const MAX_SANDBOX_MKDIR_BATCH_ARG_BYTES = 512 * 1024;

export interface WorkspaceSandboxWriteFile extends SandboxWriteFile {
  failedPath?: WorkspaceBridgeFailedPath;
  sourcePath?: Pick<WorkspaceBridgeFailedPath, "root" | "path">;
}

/** The sandbox surface the transfer path actually uses. */
export type SandboxTransferTarget = Pick<SandboxHandle, "writeFile" | "writeFiles" | "mkdir" | "mkdirMany">;

export interface SandboxDirectoryCreate {
  /** Caller-space directory path, echoed back verbatim when creation fails. */
  path: string;
  /** Server-derived absolute sandbox destination for this directory. */
  absolutePath: string;
}

export function chunkSandboxDirectories(directories: readonly SandboxDirectoryCreate[]): SandboxDirectoryCreate[][] {
  const chunks: SandboxDirectoryCreate[][] = [];
  let chunk: SandboxDirectoryCreate[] = [];
  let bytes = 0;
  for (const directory of directories) {
    // Include one separator byte per path; the command and argv terminator are
    // deliberately left with a large safety margin by the 512 KiB ceiling.
    const pathBytes = Buffer.byteLength(directory.absolutePath) + 1;
    if (chunk.length > 0 && bytes + pathBytes > MAX_SANDBOX_MKDIR_BATCH_ARG_BYTES) {
      chunks.push(chunk);
      chunk = [];
      bytes = 0;
    }
    chunk.push(directory);
    bytes += pathBytes;
  }
  if (chunk.length > 0) chunks.push(chunk);
  return chunks;
}

export function bump(skipped: Record<string, number>, reason: string): void {
  skipped[reason] = (skipped[reason] ?? 0) + 1;
}

/**
 * Run `task` over `items` with at most `limit` in flight, returning results in
 * the ORIGINAL item order. Callers fold the results sequentially afterwards, so
 * observable ordering never depends on completion order. `task` must be total —
 * a rejection here escapes to the caller and stops the remaining items.
 */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  await runInLanes(items, limit, async (item, index) => {
    results[index] = await task(item, index);
  });
  return results;
}

export function chunkSandboxWrites(files: WorkspaceSandboxWriteFile[]): WorkspaceSandboxWriteFile[][] {
  const chunks: WorkspaceSandboxWriteFile[][] = [];
  let chunk: WorkspaceSandboxWriteFile[] = [];
  let chunkBytes = 0;
  for (const file of files) {
    const size = file.content.byteLength;
    if (chunk.length > 0 && chunkBytes + size > MAX_SANDBOX_WRITE_BATCH_BYTES) {
      chunks.push(chunk);
      chunk = [];
      chunkBytes = 0;
    }
    chunk.push(file);
    chunkBytes += size;
  }
  if (chunk.length > 0) chunks.push(chunk);
  return chunks;
}

interface SandboxWriteChunkOutcome {
  count: number;
  bytes: number;
  failedPaths: WorkspaceBridgeFailedPath[];
}

async function writeSandboxChunk(
  sb: SandboxTransferTarget,
  chunk: WorkspaceSandboxWriteFile[],
  assertWriteAllowed?: () => void,
): Promise<SandboxWriteChunkOutcome> {
  if (sb.writeFiles) {
    try {
      await sb.writeFiles(chunk);
      return {
        count: chunk.length,
        bytes: chunk.reduce((n, file) => n + file.content.byteLength, 0),
        failedPaths: [],
      };
    } catch {
      // Fall through to per-file writes so one bad batch does not mask every
      // other transferable file in the chunk.
    }
  }
  const written = await mapWithConcurrency(chunk, SANDBOX_SINGLE_WRITE_CONCURRENCY, async (file) => {
    assertWriteAllowed?.();
    try {
      await sb.writeFile(file.path, file.content, file.mode);
      return true;
    } catch {
      return false;
    }
  });
  const outcome: SandboxWriteChunkOutcome = { count: 0, bytes: 0, failedPaths: [] };
  chunk.forEach((file, index) => {
    if (written[index]) {
      outcome.count++;
      outcome.bytes += file.content.byteLength;
    } else {
      outcome.failedPaths.push(file.failedPath ?? { root: "project", path: file.path, reason: "transfer_failed" });
    }
  });
  return outcome;
}

export const SANDBOX_REMOVE_CONCURRENCY = 8;

/** Remove independent scratch files in parallel while attempting every path. */
export async function removeSandboxFiles(
  sb: Pick<SandboxHandle, "removeFile">,
  paths: readonly string[],
  onFailure: (path: string, error: unknown) => void = () => {},
  assertRemoveAllowed?: () => void,
): Promise<void> {
  await mapWithConcurrency(paths, SANDBOX_REMOVE_CONCURRENCY, async (path) => {
    assertRemoveAllowed?.();
    try {
      await sb.removeFile(path);
    } catch (error) {
      onFailure(path, error);
    }
  });
}

/**
 * Transfer `files` to the sandbox as batched writes, overlapping whole chunks.
 *
 * Chunks run concurrently but their outcomes are folded in chunk order, so the
 * `failedPaths` sequence and the `transfer_failed` counter are exactly what a
 * strictly sequential transfer would have produced.
 */
export async function writeSandboxFilesInBatches(
  sb: SandboxTransferTarget,
  files: WorkspaceSandboxWriteFile[],
  skipped: Record<string, number>,
  assertWriteAllowed?: () => void,
): Promise<{ count: number; bytes: number; failedPaths: WorkspaceBridgeFailedPath[] }> {
  const chunks = chunkSandboxWrites(files);
  const outcomes = await mapWithConcurrency(chunks, SANDBOX_WRITE_BATCH_CONCURRENCY, (chunk) => {
    assertWriteAllowed?.();
    return writeSandboxChunk(sb, chunk, assertWriteAllowed);
  });
  let count = 0;
  let bytes = 0;
  const failedPaths: WorkspaceBridgeFailedPath[] = [];
  for (const outcome of outcomes) {
    count += outcome.count;
    bytes += outcome.bytes;
    for (const failedPath of outcome.failedPaths) {
      // Count the path under the very reason it carries, so the settlement
      // receipt can join the two and name the lost file. Overwriting a
      // caller's reason here would silently unpair it from its own counter --
      // the exact break this labeling exists to end -- so the caller's reason
      // drives the histogram instead.
      bump(skipped, failedPath.reason);
      failedPaths.push(failedPath);
    }
  }
  return { count, bytes, failedPaths };
}

/**
 * Create every directory concurrently, reporting failures in the caller's
 * original order so each caller keeps its own failure verdict (the push fan-out
 * records every failure; the restore fan-out stops at the first).
 *
 * Creation is recursive and idempotent on every backend, so overlapping
 * siblings that share an uncreated parent is safe.
 */
export async function createSandboxDirectories(
  sb: SandboxTransferTarget,
  directories: readonly SandboxDirectoryCreate[],
  options: { stopOnFirstFailure?: boolean; assertWriteAllowed?: () => void } = {},
): Promise<{ failedPaths: string[] }> {
  // Restore aborts on the first failure, so draining the rest buys nothing and
  // costs a great deal: the list runs to MAX_BRIDGE_FILES and every backend
  // mkdir is a retried HTTP request, so a sandbox that has gone bad would spend
  // minutes of backoff before reporting incomplete — on exactly the turns this
  // module exists to make faster. Push keeps draining because it reports every
  // failed path.
  const attempt = async (directory: SandboxDirectoryCreate) => {
    options.assertWriteAllowed?.();
    try {
      await sb.mkdir(directory.absolutePath, true);
      return true;
    } catch {
      return false;
    }
  };

  let created: Array<boolean | undefined>;
  const mkdirMany = sb.mkdirMany?.bind(sb);
  if (mkdirMany) {
    const batches = chunkSandboxDirectories(directories);
    let batchOffset = 0;
    const indexedBatches = batches.map((batch) => {
      const offset = batchOffset;
      batchOffset += batch.length;
      return { batch, offset };
    });
    const attemptBatch = async (batch: SandboxDirectoryCreate[], offset: number): Promise<void> => {
      options.assertWriteAllowed?.();
      try {
        await mkdirMany(batch.map((directory) => directory.absolutePath));
        for (let index = 0; index < batch.length; index++) created[offset + index] = true;
        return;
      } catch {
        // A failed batch only tells us that one path in it failed. Re-run the
        // paths individually to retain the existing per-path diagnostics.
        for (const [index, directory] of batch.entries()) {
          const result = await attempt(directory);
          created[offset + index] = result;
          if (!result && options.stopOnFirstFailure === true) break;
        }
      }
    };

    created = new Array<boolean | undefined>(directories.length);
    if (options.stopOnFirstFailure === true) {
      for (const { batch, offset: batchStart } of indexedBatches) {
        await attemptBatch(batch, batchStart);
        const end = Math.min(batchStart + batch.length, created.length);
        if (created.slice(batchStart, end).includes(false)) break;
      }
    } else {
      await mapWithConcurrency(indexedBatches, SANDBOX_MKDIR_CONCURRENCY, ({ batch, offset }) => {
        return attemptBatch(batch, offset);
      });
    }
  } else if (options.stopOnFirstFailure === true) {
    // A failing backend call is the SLOW one — the Vercel client retries with
    // backoff — so checking a flag at task start does not bound anything: the
    // other lanes keep pulling work for as long as the failure takes to reject.
    // Running in waves and settling each one before starting the next bounds the
    // work after a failure to a single wave instead of the whole list.
    created = new Array<boolean | undefined>(directories.length);
    for (let start = 0; start < directories.length; start += SANDBOX_MKDIR_CONCURRENCY) {
      const wave = directories.slice(start, start + SANDBOX_MKDIR_CONCURRENCY);
      const settled = await Promise.all(wave.map(attempt));
      for (const [offset, result] of settled.entries()) created[start + offset] = result;
      if (settled.includes(false)) break;
    }
  } else {
    created = await mapWithConcurrency(directories, SANDBOX_MKDIR_CONCURRENCY, attempt);
  }

  // Only a directory that was actually attempted and failed is a failed path.
  // Entries skipped after an abort are `undefined` and must not be reported as
  // failures, or the caller would blame directories it never tried.
  const failedPaths: string[] = [];
  for (const [index, directory] of directories.entries()) {
    if (created[index] === false) failedPaths.push(directory.path);
  }
  return { failedPaths };
}
