import type { TilePlacement } from "./canvas-layout";

export interface FileViewport {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface ViewportSelectionOptions {
  overscan?: number;
  initialCount?: number;
  forcedFileIds?: ReadonlySet<string>;
}

const DEFAULT_INITIAL_TILE_COUNT = 48;

export function selectViewportPlacements(
  placements: readonly TilePlacement[],
  viewport: FileViewport | null,
  options: ViewportSelectionOptions = {},
): TilePlacement[] {
  if (placements.length === 0) return [];

  const forcedFileIds = options.forcedFileIds;
  if (!viewport) {
    const initialCount = Math.max(0, options.initialCount ?? DEFAULT_INITIAL_TILE_COUNT);
    const spatiallyOrdered = [...placements].sort((left, right) => left.y - right.y || left.x - right.x);
    const initial = spatiallyOrdered.slice(0, initialCount);
    if (!forcedFileIds?.size) return initial;
    const initialIds = new Set(initial.map((placement) => placement.fileId));
    return [
      ...initial,
      ...spatiallyOrdered.filter(
        (placement) => forcedFileIds.has(placement.fileId) && !initialIds.has(placement.fileId),
      ),
    ];
  }

  if (viewport.width <= 0 || viewport.height <= 0) return [];
  const overscan = Math.max(0, options.overscan ?? 0);
  const left = viewport.x - overscan;
  const top = viewport.y - overscan;
  const right = viewport.x + viewport.width + overscan;
  const bottom = viewport.y + viewport.height + overscan;

  return placements.filter(
    (placement) =>
      forcedFileIds?.has(placement.fileId) ||
      (placement.x < right &&
        placement.x + placement.w > left &&
        placement.y < bottom &&
        placement.y + placement.h > top),
  );
}
