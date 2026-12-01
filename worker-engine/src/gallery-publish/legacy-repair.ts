// Not in the open-source edition. Private source: same path.
// The private module repairs two Production gallery items by id; this edition has none, so no
// item ever gets a repair and a source passes through unchanged.
import type { GalleryPreflightSource } from "./preflight.ts";

/** Hidden repair kinds (the editions guide, rule 3): no value exists in this edition. */
export type LegacyGalleryRepair = never;

export function legacyGalleryRepairForItem(_galleryItemId: string): LegacyGalleryRepair | undefined {
  return undefined;
}

export function repairLegacyGallerySource(
  source: GalleryPreflightSource,
  _repair: LegacyGalleryRepair,
): GalleryPreflightSource {
  return source;
}
