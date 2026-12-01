/** Talent badges shown before "+N more" in a wide hero column: about two rows. */
export const DESKTOP_COLLAPSED = 10;
/** Talent badges shown collapsed in a narrow hero column (tablet, or desktop with the sidebar open). */
export const NARROW_COLLAPSED = 4;
/** Below this hero-column width, the collapsed list is the narrow one. */
export const NARROW_COLUMN_MAX_PX = 600;

export function collapsedStarterCount(columnWidthPx: number): number {
  return columnWidthPx < NARROW_COLUMN_MAX_PX ? NARROW_COLLAPSED : DESKTOP_COLLAPSED;
}

/** The badges to draw and how many "+N more" hides. Expanded, or short enough, shows every badge. */
export function collapseStarters<T>(
  items: readonly T[],
  count: number,
  expanded: boolean,
): { visible: readonly T[]; hiddenCount: number } {
  if (expanded || items.length <= count) return { visible: items, hiddenCount: 0 };
  return { visible: items.slice(0, count), hiddenCount: items.length - count };
}
