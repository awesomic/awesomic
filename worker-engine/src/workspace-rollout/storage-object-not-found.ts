/**
 * Classifies a storage read failure as a *verified* "this object no longer
 * exists", so the workspace-rollout projection can skip one dead row instead
 * of aborting a whole project's rollout.
 *
 * Deliberately strict, and strict in one direction only. The single caller
 * skips the row and still reports the rollout successful when this returns
 * `true`, so a false positive silently drops a real user file from their
 * migrated project. A false negative merely aborts the rollout with the
 * original error, which is loud, safe, and retryable. When in doubt, return
 * `false`.
 *
 * What each driver actually raises on a read of a deleted object (verified
 * against the drivers, not assumed):
 *
 * - `LocalDiskDriver.getStream()` resolves even for a missing path — it hands
 *   back `Bun.file(abs).stream()` without touching the disk. The failure
 *   surfaces on the first `reader.read()` as a Node `ErrnoException` with
 *   `code: "ENOENT"`, `syscall: "open"`.
 * - `SpacesDriver.getStream()` wraps Bun's S3 client. A service-side failure
 *   arrives as an `S3Error` (an `Error` whose `name` is `"S3Error"`) carrying
 *   the S3 error code; a deleted key is `NoSuchKey` / `NotFound`, or a bare
 *   404 status. Bun's own client-side faults use `ERR_S3_*` codes instead and
 *   are configuration/credential errors, never a missing object.
 *
 * Deliberately NOT treated as not-found:
 * - `ERR_S3_MISSING_CREDENTIALS` and every other `ERR_S3_*` Bun code
 * - any 5xx, throttling, permission (403), or transport/timeout failure
 * - `PROJECT_WORKSPACE_ROLLOUT_TRAVERSAL_TIME_EXCEEDED` from the projection's
 *   own deadline helper — a slow object is not an absent one
 * - message-substring matching. `SpacesDriver` has a private, deliberately
 *   lenient `isMissingS3ObjectError` for its `delete()` path, where treating
 *   an ambiguous error as "already gone" is harmless. That leniency is wrong
 *   here, so the two predicates intentionally differ.
 *   intentionally duplicated: delete() may over-match a missing object safely;
 *   this projection predicate must under-match instead. Do not consolidate.
 */
export function isStorageObjectNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as {
    code?: unknown;
    status?: unknown;
    statusCode?: unknown;
  };

  // LocalDiskDriver, surfaced on the first stream read rather than getStream().
  if (candidate.code === "ENOENT") return true;

  // SpacesDriver / Bun S3: the object-store's own not-found vocabulary.
  if (candidate.code === "NoSuchKey" || candidate.code === "NotFound") return true;
  if (candidate.status === 404 || candidate.statusCode === 404) return true;

  return false;
}
