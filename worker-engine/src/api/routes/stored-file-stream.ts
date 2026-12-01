/**
 * The single reader for a `project_files` row's bytes.
 *
 * Reading a file row is not just a storage call: rows written before the
 * Spaces/local-disk key scheme (`kind = 'generated_artifact'` with a bare
 * relative `storage_path`) still live on the worker's own disk under
 * `artifacts/`, and `resolveLegacyGeneratedArtifactPath` is what finds them.
 * Generated artifacts are exactly what a user selects in the Files panel, so a
 * route that skips the legacy branch and calls `driver.getStream` directly
 * silently loses them.
 *
 * Extracted from `createFileContentHandlers`'s closure (PR: bulk zip download)
 * so the download, stream, version-content and archive routes share one
 * implementation. Routes must not call the storage driver directly for a
 * `project_files` row — go through here.
 */

import { ValidationError } from "@/shared/errors.ts";
import { getStorageDriver, type StorageDriver } from "@/storage/index.ts";
import { type FileRow, resolveLegacyGeneratedArtifactPath } from "./files-helpers.ts";

/** The columns `getStoredFileStream` actually reads. */
export type StoredFileRow = Pick<FileRow, "kind" | "storage_path">;

/**
 * Open a readable stream over one file row's bytes, legacy artifact path first.
 *
 * `range.end` is inclusive, matching `StorageDriver.getStream`'s `Range`.
 * Throws `ValidationError` when the row has neither a legacy artifact on disk
 * nor a `storage_path`.
 */
export async function getStoredFileStream(
  file: StoredFileRow,
  storage?: StorageDriver,
  range?: { start: number; end?: number },
): Promise<ReadableStream> {
  const legacyPath = resolveLegacyGeneratedArtifactPath(file);
  if (legacyPath) {
    const artifactFile = Bun.file(legacyPath);
    if (await artifactFile.exists()) {
      if (range) return artifactFile.slice(range.start, range.end !== undefined ? range.end + 1 : undefined).stream();
      return artifactFile.stream();
    }
  }
  if (!file.storage_path) throw new ValidationError("file has no storage_path");
  return (storage ?? getStorageDriver()).getStream(file.storage_path, range);
}

/**
 * The byte size of one file row, resolved in the same order
 * `getStoredFileStream` resolves its bytes — legacy artifact path first, then
 * the driver's `head`.
 *
 * `project_files.size_bytes` stays the fast path and callers should prefer it.
 * This exists for the rows the catalog never sized: `generated_artifact` rows
 * are written without `size_bytes`, so a caller that needs a number before
 * opening the object — a byte cap — would otherwise have to drop exactly the
 * files this product exists to produce.
 *
 * Returns null when neither source can size the row. Callers treat that as
 * "not readable"; sizing it as 0 would walk an unbounded object past a cap.
 */
export async function getStoredFileSize(file: StoredFileRow, storage?: StorageDriver): Promise<number | null> {
  const legacyPath = resolveLegacyGeneratedArtifactPath(file);
  if (legacyPath) {
    const artifactFile = Bun.file(legacyPath);
    if (await artifactFile.exists()) {
      const size = artifactFile.size;
      if (Number.isFinite(size) && size >= 0) return size;
    }
  }
  if (!file.storage_path) return null;
  try {
    const head = await (storage ?? getStorageDriver()).head(file.storage_path);
    if (head && Number.isFinite(head.size) && head.size >= 0) return head.size;
  } catch {
    return null;
  }
  return null;
}
