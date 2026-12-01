/** A box in one coordinate space (CSS px). */
export interface ViewBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Inset that keeps a floating control off the visible area's edges. */
const EDGE_INSET = 8;

/**
 * Where to place something of `size` at `point` so it stays inside `view`, at
 * least 8px from each edge. Along an axis the view cannot hold it on, it
 * starts at the view's near edge plus the inset.
 */
export function clampIntoView(
  point: { left: number; top: number },
  size: { width: number; height: number },
  view: ViewBox,
): { left: number; top: number } {
  const clamp = (value: number, start: number, length: number, extent: number) => {
    const min = start + EDGE_INSET;
    const max = start + extent - length - EDGE_INSET;
    return max < min ? min : Math.min(Math.max(value, min), max);
  };
  return {
    left: clamp(point.left, view.left, size.width, view.width),
    top: clamp(point.top, view.top, size.height, view.height),
  };
}
