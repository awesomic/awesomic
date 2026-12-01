import { PreparedPreviewDocumentCapacityError } from "@/lib/prepared-preview-document-cache";

export type ThumbnailLoadOutcome = "retry" | "failed" | "ignore";

/**
 * How a thumbnail should react to a rejected prepared-document load.
 *
 * `retry` — the cache was momentarily full, not the slide's fault. A filmstrip's
 * visibility buffer can mount more thumbnails than the pending-load cap, and
 * every mounted thumbnail holds a lease, so the overflow is rejected until a
 * neighbour settles and frees a slot. Showing "Preview unavailable" there would
 * mark a perfectly good slide permanently broken.
 *
 * `ignore` — an abort is teardown (unmount, path change), never a failure.
 */
export function thumbnailLoadOutcome(error: unknown): ThumbnailLoadOutcome {
  if (error instanceof PreparedPreviewDocumentCapacityError) return "retry";
  if (error instanceof DOMException && error.name === "AbortError") return "ignore";
  return "failed";
}
