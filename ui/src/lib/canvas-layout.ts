/**
 * Pure helpers for composing the ProjectCanvas surface: auto-placement for
 * files without an explicit canvas_items row, and rect math for
 * folder-area hit detection + rubber-band creation (Sprint 2 T2.3).
 */

import type { CanvasItem } from "@/api/canvas";
import type { ProjectFile } from "@/api/files";

export interface TilePlacement {
  fileId: string;
  x: number;
  y: number;
  w: number;
  h: number;
  z: number;
  /** Whether this placement was user-chosen (true) or synthesised (false). */
  pinned: boolean;
}

// Shared icon-cell footprint for the Finder-style grid. Files and folders use
// the SAME cell so a mixed grid reads as a uniform macOS-desktop icon view:
// a ~64px-tall icon/thumbnail (matching the folder icon height) + a 2-line
// filename label below.
export const CELL_W = 120;
export const CELL_H = 116;

// Shared `…` action-menu chrome for grid tiles (files + folders) so the button
// sits in the SAME corner with the SAME padding and reads as a visible chip
// over image thumbnails (§27 review). SLOT positions the button; TRIGGER styles
// it. Both layers consume these so file/image/folder stay consistent.
export const TILE_MENU_SLOT =
  "absolute top-1.5 right-1.5 z-20 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100";
export const TILE_MENU_TRIGGER =
  "border border-border bg-background/90 text-foreground shadow-sm backdrop-blur-sm hover:bg-background";
const GUTTER = 24;
const COLUMNS = 6;
const AUTO_ORIGIN_X = 80;
const AUTO_ORIGIN_Y = 80;

const FOLDER_MIN_W = 300;
const FOLDER_MIN_H = 120;
const FOLDER_HEADER_H = 44;
const FOLDER_ROW_H = 32;
const FOLDER_BODY_PADDING_H = 8;
const FOLDER_BODY_PADDING_X = 8;
const FOLDER_GENERATED_CARD_W = 720;
export const FOLDER_GENERATED_CARD_H = 340;
export const FOLDER_FILE_PREVIEW_CARD_H = 300;
export const FOLDER_HTML_PREVIEW_CARD_H = 420;
const FOLDER_GENERATED_CHROME_W = 40;
const FOLDER_CHILD_GAP = 6;
const MAX_AUTO_SLOT_SEARCH_ROWS = 200;

export type GeneratedArtifactHeights = ReadonlyMap<string, number>;
const CANVAS_PREVIEW_HIDDEN_LABEL = "canvas_preview_hidden";

export function sortFolderFilesForCanvas(files: ProjectFile[]): ProjectFile[] {
  return [...files].sort((a, b) => {
    const aGenerated = a.kind === "generated_artifact";
    const bGenerated = b.kind === "generated_artifact";
    if (aGenerated !== bGenerated) return aGenerated ? 1 : -1;
    return 0;
  });
}

export function isHtmlProjectFile(file: ProjectFile): boolean {
  const name = file.name.toLowerCase();
  return (
    file.mimeType === "text/html" ||
    file.mimeType === "application/xhtml+xml" ||
    name.endsWith(".html") ||
    name.endsWith(".htm")
  );
}

export function isMarkdownProjectFile(file: ProjectFile): boolean {
  const name = file.name.toLowerCase();
  const mime = (file.mimeType ?? "").toLowerCase();
  return (
    mime === "text/markdown" ||
    mime === "text/x-markdown" ||
    mime.includes("markdown") ||
    name.endsWith(".md") ||
    name.endsWith(".markdown")
  );
}

export function isImageProjectFile(file: ProjectFile): boolean {
  return (file.mimeType ?? "").toLowerCase().startsWith("image/");
}

export function isSvgProjectFile(file: ProjectFile): boolean {
  const mime = (file.mimeType ?? "").toLowerCase();
  return mime === "image/svg+xml" || file.name.toLowerCase().endsWith(".svg");
}

export function isFolderPreviewFile(file: ProjectFile): boolean {
  return (
    file.kind === "generated_artifact" ||
    isImageProjectFile(file) ||
    isHtmlProjectFile(file) ||
    isMarkdownProjectFile(file)
  );
}

export function shouldPreviewFileOnCanvas(file: ProjectFile): boolean {
  return isFolderPreviewFile(file) && !file.labels.includes(CANVAS_PREVIEW_HIDDEN_LABEL);
}

export function getFolderPreviewHeight(file: ProjectFile, generatedHeights?: GeneratedArtifactHeights): number {
  if (file.kind === "generated_artifact") return generatedHeights?.get(file.id) ?? FOLDER_GENERATED_CARD_H;
  if (isHtmlProjectFile(file)) return FOLDER_HTML_PREVIEW_CARD_H;
  return FOLDER_FILE_PREVIEW_CARD_H;
}

// Every file kind now renders as the same uniform icon cell (thumbnail/type
// icon + filename label), so the grid tiles like a macOS Finder icon view
// instead of a loaded canvas of type-specific cards.
export function getCanvasFileSize(_file: ProjectFile): { w: number; h: number } {
  return { w: CELL_W, h: CELL_H };
}

export function getFolderCanvasSize(
  files: ProjectFile[],
  generatedHeights?: GeneratedArtifactHeights,
): { w: number; h: number } {
  const previewCount = files.filter(shouldPreviewFileOnCanvas).length;
  const rowCount = files.length - previewCount;
  const gapCount = Math.max(0, files.length - 1);
  const previewHeight = files.reduce((total, file) => {
    if (!shouldPreviewFileOnCanvas(file)) return total;
    return total + getFolderPreviewHeight(file, generatedHeights);
  }, 0);
  const contentH =
    FOLDER_HEADER_H + FOLDER_BODY_PADDING_H + rowCount * FOLDER_ROW_H + previewHeight + gapCount * FOLDER_CHILD_GAP;
  return {
    w: previewCount > 0 ? FOLDER_GENERATED_CARD_W + FOLDER_GENERATED_CHROME_W : FOLDER_MIN_W,
    h: Math.max(FOLDER_MIN_H, contentH),
  };
}

export function getFolderChildRects(
  folder: Rect,
  files: ProjectFile[],
  generatedHeights?: GeneratedArtifactHeights,
): Map<string, Rect> {
  const rects = new Map<string, Rect>();
  let y = folder.y + FOLDER_HEADER_H + FOLDER_BODY_PADDING_H;
  for (const file of files) {
    const h = shouldPreviewFileOnCanvas(file) ? getFolderPreviewHeight(file, generatedHeights) : FOLDER_ROW_H;
    rects.set(file.id, {
      x: folder.x + FOLDER_BODY_PADDING_X,
      y,
      w: Math.max(0, folder.w - FOLDER_BODY_PADDING_X * 2),
      h,
    });
    y += h + FOLDER_CHILD_GAP;
  }
  return rects;
}

function verticallyOverlap(a: Rect, b: Rect): boolean {
  return a.y < b.y + b.h && b.y < a.y + a.h;
}

export function separateHorizontalOverlaps<T extends Rect>(areas: T[], gap = GUTTER): T[] {
  const placed: T[] = [];
  return areas.map((area) => {
    let x = area.x;
    let shifted = true;
    while (shifted) {
      shifted = false;
      const candidate = { ...area, x };
      for (const previous of placed) {
        const minimumX = previous.x + previous.w + gap;
        if (verticallyOverlap(candidate, previous) && x >= previous.x && x < minimumX) {
          x = minimumX;
          shifted = true;
        }
      }
    }
    const next = { ...area, x } as T;
    placed.push(next);
    return next;
  });
}

function withGap(rect: Rect, gap: number): Rect {
  return {
    x: rect.x - gap,
    y: rect.y - gap,
    w: rect.w + gap * 2,
    h: rect.h + gap * 2,
  };
}

function isOpenCanvasSlot(candidate: Rect, occupied: Rect[], gap: number): boolean {
  return !occupied.some((rect) => rectsIntersect(candidate, withGap(rect, gap)));
}

/** Each column stores blocked row intervals, not one entry per covered cell.
 * Monotonic row cursors preserve row-major placement without repeatedly scanning
 * all prior tiles; even a very tall saved pin only contributes one interval. */
function createUniformGridSlots(
  occupied: readonly Rect[],
  {
    cellW,
    cellH,
    gap,
    columns,
    originX,
    originY,
  }: {
    cellW: number;
    cellH: number;
    gap: number;
    columns: number;
    originX: number;
    originY: number;
  },
): () => { x: number; y: number } {
  const stepX = cellW + gap;
  const stepY = cellH + gap;
  const blocked = Array.from({ length: columns }, () => [] as Array<{ start: number; end: number }>);
  for (const rect of occupied) {
    // Strict overlap bounds match rectsIntersect(candidate, withGap(pin, gap)).
    const firstCol = Math.max(0, Math.floor((rect.x - gap - originX - cellW) / stepX) + 1);
    const lastCol = Math.min(columns - 1, Math.ceil((rect.x + rect.w + gap - originX) / stepX) - 1);
    const start = Math.max(0, Math.floor((rect.y - gap - originY - cellH) / stepY) + 1);
    const end = Math.ceil((rect.y + rect.h + gap - originY) / stepY) - 1;
    if (end < start) continue;
    for (let col = firstCol; col <= lastCol; col += 1) blocked[col]?.push({ start, end });
  }
  for (const intervals of blocked) intervals.sort((a, b) => a.start - b.start);
  const nextRows = new Array<number>(columns).fill(0);
  const intervalIndexes = new Array<number>(columns).fill(0);
  const advance = (column: number) => {
    let row = nextRows[column] ?? 0;
    let index = intervalIndexes[column] ?? 0;
    const intervals = blocked[column] ?? [];
    let interval = intervals[index];
    while (interval && interval.start <= row) {
      row = Math.max(row, interval.end + 1);
      interval = intervals[++index];
    }
    nextRows[column] = row;
    intervalIndexes[column] = index;
  };
  for (let col = 0; col < columns; col += 1) advance(col);
  return () => {
    let column = 0;
    for (let col = 1; col < columns; col += 1) {
      if ((nextRows[col] ?? 0) < (nextRows[column] ?? 0)) column = col;
    }
    const row = nextRows[column] ?? 0;
    nextRows[column] = row + 1;
    advance(column);
    return { x: originX + column * stepX, y: originY + row * stepY };
  };
}

/**
 * Compose placements for root-level files (those with `parentFolderId == null`).
 * Files with a `canvas_items` row land at their saved coords; files without
 * one get an auto-placement in a 6-column grid offset from the top-left.
 *
 * Files inside a folder are NOT returned here — they are rendered by
 * `FolderLayer` inside their folder's rect. The root canvas would otherwise
 * render a file both at the root grid AND (visually) overlapping its folder,
 * which surfaced as "Demo v3.mov uploaded to Folder 5 but appears at root"
 * (2026-04-22 bug).
 */
export function composePlacements(
  files: ProjectFile[],
  canvasItems: CanvasItem[],
  currentFolderId: string | null = null,
): TilePlacement[] {
  const pinnedByFileId = new Map<string, CanvasItem>();
  for (const item of canvasItems) {
    if (item.itemKind === "file") pinnedByFileId.set(item.itemId, item);
  }
  const occupied: Rect[] = [];
  for (const file of files) {
    if ((file.parentFolderId ?? null) !== currentFolderId) continue;
    const pin = pinnedByFileId.get(file.id);
    if (pin) occupied.push({ x: pin.x, y: pin.y, w: Math.max(pin.w, CELL_W), h: Math.max(pin.h, CELL_H) });
  }
  const nextSlot = createUniformGridSlots(occupied, {
    cellW: CELL_W,
    cellH: CELL_H,
    gap: GUTTER,
    columns: COLUMNS,
    originX: AUTO_ORIGIN_X,
    originY: AUTO_ORIGIN_Y,
  });
  const placements: TilePlacement[] = [];
  for (const file of files) {
    if ((file.parentFolderId ?? null) !== currentFolderId) continue;
    const pinned = pinnedByFileId.get(file.id);
    if (pinned) {
      const preferred = getCanvasFileSize(file);
      const placement = {
        fileId: file.id,
        x: pinned.x,
        y: pinned.y,
        w: Math.max(pinned.w, preferred.w),
        h: Math.max(pinned.h, preferred.h),
        z: pinned.z,
        pinned: true,
      };
      placements.push(placement);
    } else {
      const { w, h } = getCanvasFileSize(file);
      const slot = nextSlot();
      placements.push({
        fileId: file.id,
        x: slot.x,
        y: slot.y,
        w,
        h,
        z: 0,
        pinned: false,
      });
    }
  }
  return placements;
}

/** Axis-aligned rect — shared by FolderArea hit-detection and rubber-band. */
interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function rectsIntersect(a: Rect, b: Rect): boolean {
  return !(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y);
}

/** Normalise a rect dragged in any direction so w/h are always positive. */
export function normaliseDragRect(start: { x: number; y: number }, current: { x: number; y: number }): Rect {
  return {
    x: Math.min(start.x, current.x),
    y: Math.min(start.y, current.y),
    w: Math.abs(current.x - start.x),
    h: Math.abs(current.y - start.y),
  };
}

export interface LooseGridItem {
  id: string;
  kind: "folder" | "file";
  pinned: boolean;
  /** Saved coords — honoured only when `pinned`. */
  x?: number;
  y?: number;
  w: number;
  h: number;
  /** Loose ordering: folders-first, then `createdAt` ASC. */
  createdAt: string;
}

export interface LooseGridPlacement {
  id: string;
  kind: "folder" | "file";
  x: number;
  y: number;
  w: number;
  h: number;
  pinned: boolean;
}

export interface LooseGridOptions {
  cellW: number;
  cellH: number;
  gap?: number;
  padding?: number;
  maxRowWidth: number;
}

/**
 * Pins-aware "grid with holes" used as the DEFAULT Files-canvas layout: pinned
 * items (real `canvas_items` rows + synthetic Figma positions) stay at their
 * saved coords; every loose item flows into a uniform row-major grid that
 * AVOIDS the pinned rects. Unlike `computeAutoSortedLayout`, this never moves a
 * pinned item, so dragging one file pins it in place without scattering the
 * rest — and unlike the legacy two-origin default, folders and files share one
 * grid so they can't stack. Deterministic and pure.
 */
export function layoutLooseAroundPinned(items: LooseGridItem[], opts: LooseGridOptions): LooseGridPlacement[] {
  const gap = opts.gap ?? GUTTER;
  const padding = opts.padding ?? 0;

  const placements: LooseGridPlacement[] = [];
  const occupied: Rect[] = [];

  // Pinned first — honour saved coords and reserve their footprint.
  for (const item of items) {
    if (!item.pinned) continue;
    const x = item.x ?? padding;
    const y = item.y ?? padding;
    placements.push({ id: item.id, kind: item.kind, x, y, w: item.w, h: item.h, pinned: true });
    occupied.push({ x, y, w: item.w, h: item.h });
  }

  // Loose ordering: folders-first, then createdAt ASC, then id (stable).
  const loose = items
    .filter((item) => !item.pinned)
    .sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "folder" ? -1 : 1;
      if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

  const stepX = opts.cellW + gap;
  const stepY = opts.cellH + gap;
  const usable = Math.max(opts.cellW, opts.maxRowWidth);
  const columns = Math.max(1, Math.floor((usable + gap) / stepX));

  if (loose.length === 0) return placements;
  // All current file/folder icons have the same footprint. Share the indexed
  // allocator with composePlacements; retain collision scans only for the
  // helper's existing non-uniform loose-item contract.
  if (loose.every((item) => item.w === opts.cellW && item.h === opts.cellH)) {
    const nextSlot = createUniformGridSlots(occupied, {
      cellW: opts.cellW,
      cellH: opts.cellH,
      gap,
      columns,
      originX: padding,
      originY: padding,
    });
    for (const item of loose) {
      placements.push({ id: item.id, kind: item.kind, ...nextSlot(), w: item.w, h: item.h, pinned: false });
    }
    return placements;
  }

  for (const item of loose) {
    let placed: LooseGridPlacement | null = null;
    for (let row = 0; row < MAX_AUTO_SLOT_SEARCH_ROWS && !placed; row += 1) {
      for (let col = 0; col < columns; col += 1) {
        const candidate: Rect = { x: padding + col * stepX, y: padding + row * stepY, w: item.w, h: item.h };
        if (isOpenCanvasSlot(candidate, occupied, gap)) {
          placed = {
            id: item.id,
            kind: item.kind,
            x: candidate.x,
            y: candidate.y,
            w: item.w,
            h: item.h,
            pinned: false,
          };
          break;
        }
      }
    }
    if (!placed) {
      const bottom = occupied.reduce((max, rect) => Math.max(max, rect.y + rect.h), padding);
      placed = { id: item.id, kind: item.kind, x: padding, y: bottom + gap, w: item.w, h: item.h, pinned: false };
    }
    occupied.push({ x: placed.x, y: placed.y, w: placed.w, h: placed.h });
    placements.push(placed);
  }

  return placements;
}

export interface PersistCandidate {
  key: string;
  kind: "folder" | "file";
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  pinned: boolean;
}

/**
 * Selects the loose tiles to materialize as pins when the default grid
 * "freezes" on the first manual drag: every loose, non-excluded tile keeps its
 * current grid coords so it doesn't re-flow while the dragged tile moves.
 * Excluded keys are the dragged group (committed separately at new coords) and
 * virtual Figma frames (not backed by `canvas_items`). Folders-first, then
 * reading order (y, x, id) for deterministic output. Pure.
 */
export function selectLooseLayoutToPersist(
  candidates: PersistCandidate[],
  opts: { excludeKeys: Set<string> },
): PersistCandidate[] {
  return candidates
    .filter((c) => !c.pinned && !opts.excludeKeys.has(c.key))
    .sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "folder" ? -1 : 1;
      if (a.y !== b.y) return a.y - b.y;
      if (a.x !== b.x) return a.x - b.x;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
}
