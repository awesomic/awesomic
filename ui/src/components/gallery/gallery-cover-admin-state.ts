import type { GalleryItem } from "../../api/gallery";
import { hasReadyGalleryMotionCover } from "../../lib/gallery-motion-cover";

/** Why a Regenerate cover request was refused, keyed to whether a last-good cover is still showing. */
export function galleryCoverAdmissionFailureCopy(item: GalleryItem): string {
  return hasReadyGalleryMotionCover(item)
    ? "We couldn't render a new cover. The previous cover is unchanged."
    : "Cover rendering failed. No motion cover is available yet.";
}

export interface GalleryCoverAdminState {
  message: string | null;
  rendering: boolean;
  retryBlocked: boolean;
}

export function deriveGalleryCoverAdminState(
  item: GalleryItem,
  admissionError: string | null | undefined,
): GalleryCoverAdminState {
  const hasLastGood = hasReadyGalleryMotionCover(item);
  if (admissionError) return { message: admissionError, rendering: false, retryBlocked: false };
  switch (item.latestCoverStatus) {
    case "queued":
    case "running":
      return { message: null, rendering: true, retryBlocked: true };
    case "failed":
      return { message: galleryCoverAdmissionFailureCopy(item), rendering: false, retryBlocked: false };
    case "ambiguous":
      return {
        message: "Cover status is uncertain. Reconcile this render before retrying.",
        rendering: false,
        retryBlocked: true,
      };
    case "cancelled":
      return {
        message: hasLastGood
          ? "Cover rendering was cancelled. The previous cover remains active."
          : "Cover rendering was cancelled. No motion cover is available yet.",
        rendering: false,
        retryBlocked: false,
      };
    case "superseded":
      return {
        message: hasLastGood
          ? "Cover rendering stopped because the source changed. The previous cover remains active."
          : "Cover rendering stopped because the source changed. Generate a cover for the current source.",
        rendering: false,
        retryBlocked: false,
      };
    default:
      return { message: null, rendering: false, retryBlocked: false };
  }
}

type CoverFields = Pick<GalleryItem, "id" | "latestCoverRenderId" | "latestCoverStatus" | "latestCoverErrorCode">;

const coverMoved = (a: CoverFields, b: CoverFields): boolean =>
  (a.latestCoverRenderId ?? null) !== (b.latestCoverRenderId ?? null) ||
  (a.latestCoverStatus ?? null) !== (b.latestCoverStatus ?? null);

/**
 * Apply an inventory load without losing a Regenerate cover request still on the wire: while the server
 * reports the render the request started from, the row keeps its local (queued) cover state. Once the
 * server shows any other render, its answer wins.
 */
export function keepPendingCoverState<T extends CoverFields>(
  loaded: readonly T[],
  local: readonly T[],
  pendingStarts: ReadonlyMap<string, string | null>,
): T[] {
  return loaded.map((item) => {
    const start = pendingStarts.get(item.id);
    if (start === undefined || (item.latestCoverRenderId ?? null) !== start) return item;
    const mine = local.find((entry) => entry.id === item.id);
    return mine
      ? {
          ...item,
          latestCoverRenderId: mine.latestCoverRenderId,
          latestCoverStatus: mine.latestCoverStatus,
          latestCoverErrorCode: mine.latestCoverErrorCode,
        }
      : item;
  });
}

/** A refused-request message stays only while the server still shows the cover state it was refused on. */
export function retireCoverErrors(
  errors: Readonly<Record<string, string>>,
  local: readonly CoverFields[],
  loaded: readonly CoverFields[],
): Readonly<Record<string, string>> {
  const ids = Object.keys(errors);
  if (ids.length === 0) return errors;
  const kept: Record<string, string> = {};
  for (const [id, message] of Object.entries(errors)) {
    const before = local.find((item) => item.id === id);
    const after = loaded.find((item) => item.id === id);
    if (before && after && !coverMoved(before, after)) kept[id] = message;
  }
  return Object.keys(kept).length === ids.length ? errors : kept;
}
