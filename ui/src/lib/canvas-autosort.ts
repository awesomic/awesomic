/**
 * Canvas auto-sort — Sprint 3 §2.
 *
 * Pure layout helper: given files + folders with createdAt timestamps,
 * returns non-overlapping rects in wrapped rows. Folders first (oldest
 * first — keeps visual anchors stable as new folders land at the
 * bottom), then files (chronological by createdAt).
 *
 * Lives in `lib/` per AGENTS.md § Large-file rule — ProjectCanvas is approaching the
 * 800-LOC soft cap; new pure derivations belong here, not inline.
 */

export interface SortableItem {
  id: string;
  kind: "folder" | "file";
  createdAt: string;
  w?: number;
  h?: number;
  /** Display name — drives "name"/"kind" sorts. */
  name?: string;
  /** File content kind (image/html/markdown/…) — drives "kind" sort. */
  fileKind?: string;
  /** Byte size — drives "size" sort. */
  sizeBytes?: number | null;
  /** Last-updated timestamp. Kept for callers that still pass it; "date" sorts on createdAt. */
  updatedAt?: string;
}

export type AutoSortKey = "name" | "kind" | "date" | "size";
export type AutoSortDir = "asc" | "desc";

/** Direction each key reads naturally in, used when the caller omits sortDir. */
const NATURAL_DIR: Record<AutoSortKey, AutoSortDir> = {
  name: "asc",
  kind: "asc",
  date: "desc",
  size: "desc",
};

export interface SortedPlacement {
  id: string;
  kind: "folder" | "file";
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface AutoSortLayoutOptions {
  /** Fallback tile width in px when an item does not provide w. Default 280. */
  slotWidth?: number;
  /** Fallback tile height in px when an item does not provide h. Default 200. */
  slotHeight?: number;
  /** Gap between tiles. Default 24. */
  gap?: number;
  /** Left/top padding. Default 24. */
  padding?: number;
  /** Max columns before wrapping. Default 4 — matches a 13" MBP canvas width
   *  after the 360px drawer. */
  columns?: number;
  /** Explicit row width in px. Defaults to a width that allows two wide artifacts. */
  maxRowWidth?: number;
  /** Within each kind group, sort by this key instead of createdAt ASC. */
  sortKey?: AutoSortKey;
  /**
   * Direction for `sortKey`. Omit to keep each key's natural direction
   * (A→Z for name/kind, newest/largest first for date/size).
   */
  sortDir?: AutoSortDir;
}

const DEFAULTS = {
  slotWidth: 280,
  slotHeight: 200,
  gap: 24,
  padding: 24,
  columns: 4,
} as const;

function resolveMaxRowWidth(
  items: SortableItem[],
  slotWidth: number,
  gap: number,
  columns: number,
  explicit?: number,
): number {
  if (explicit !== undefined) return explicit;
  const gridWidth = columns * slotWidth + Math.max(0, columns - 1) * gap;
  const widest = items.reduce((max, item) => Math.max(max, item.w ?? slotWidth), slotWidth);
  const twoWideColumns = widest * 2 + gap;
  return Math.max(gridWidth, twoWideColumns);
}

function makeComparator(sortKey?: AutoSortKey, sortDir?: AutoSortDir): (a: SortableItem, b: SortableItem) => number {
  const byName = (a: SortableItem, b: SortableItem) => (a.name ?? "").localeCompare(b.name ?? "");
  if (!sortKey) return (a, b) => a.createdAt.localeCompare(b.createdAt);
  // Each primary is ASCENDING and the name breaks its ties; the direction then
  // flips the pair as a whole. Folders carry no fileKind/sizeBytes/updatedAt, so
  // under kind/date/size their primary is always a tie and the name is what
  // actually orders them — which is exactly why the flip has to cover the
  // tiebreak too, or the direction control would be inert for every folder.
  let primary: (a: SortableItem, b: SortableItem) => number;
  switch (sortKey) {
    case "name":
      primary = byName;
      break;
    case "kind":
      primary = (a, b) => (a.fileKind ?? "").localeCompare(b.fileKind ?? "");
      break;
    case "date":
      // createdAt, not updatedAt: the list view's date column shows createdAt,
      // so reading updatedAt here made one Sort choice produce two different
      // orders in the two views of the same folder.
      primary = (a, b) => a.createdAt.localeCompare(b.createdAt);
      break;
    default:
      primary = (a, b) => (a.sizeBytes ?? 0) - (b.sizeBytes ?? 0);
      break;
  }
  const dir = (sortDir ?? NATURAL_DIR[sortKey]) === "asc" ? 1 : -1;
  return (a, b) => dir * (primary(a, b) || byName(a, b)) || a.id.localeCompare(b.id);
}

/**
 * Produce a non-overlapping layout for every sortable item. Deterministic: same
 * input order + createdAt → same output.
 *
 * Sort order:
 *   1. Folders sorted by createdAt ASC (oldest first), then
 *   2. Files sorted by createdAt ASC.
 *
 * Empty input → empty output (no-op sort is safe to PATCH).
 */
export function computeAutoSortedLayout(items: SortableItem[], options: AutoSortLayoutOptions = {}): SortedPlacement[] {
  const {
    slotWidth,
    slotHeight,
    gap,
    padding,
    columns,
    maxRowWidth: explicitMaxRowWidth,
    sortKey,
    sortDir,
  } = { ...DEFAULTS, ...options };

  // Two-phase sort for stability: group by kind, then sort by createdAt
  // inside each group. Folders come first because they're containers —
  // files that were just reparented into a folder already disappear from
  // the root canvas, so folders-first keeps the visual anchor at the top.
  const folders: SortableItem[] = [];
  const files: SortableItem[] = [];
  for (const it of items) {
    if (it.kind === "folder") folders.push(it);
    else files.push(it);
  }
  const comparator = makeComparator(sortKey, sortDir);
  folders.sort(comparator);
  files.sort(comparator);

  const ordered = [...folders, ...files];
  const maxRowWidth = resolveMaxRowWidth(ordered, slotWidth, gap, columns, explicitMaxRowWidth);
  const out: SortedPlacement[] = [];
  let x = padding;
  let y = padding;
  let rowHeight = 0;
  for (const item of ordered) {
    const w = item.w ?? slotWidth;
    const h = item.h ?? slotHeight;
    if (out.length > 0 && x > padding && x + w > padding + maxRowWidth) {
      x = padding;
      y += rowHeight + gap;
      rowHeight = 0;
    }
    out.push({
      id: item.id,
      kind: item.kind,
      x,
      y,
      w,
      h,
    });
    x += w + gap;
    rowHeight = Math.max(rowHeight, h);
  }
  return out;
}
