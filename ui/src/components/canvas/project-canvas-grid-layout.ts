import type { CanvasItem } from "@/api/canvas";
import type { ProjectFile } from "@/api/files";
import type { ProjectFolder } from "@/api/folders";
import type { FolderIconAreaProps } from "@/components/canvas/FolderIconLayer";
import { type AutoSortDir, type AutoSortKey, computeAutoSortedLayout, type SortableItem } from "@/lib/canvas-autosort";
import {
  CELL_H,
  CELL_W,
  isHtmlProjectFile,
  isImageProjectFile,
  isMarkdownProjectFile,
  type LooseGridItem,
  layoutLooseAroundPinned,
  type TilePlacement,
} from "@/lib/canvas-layout";

/**
 * The two grid projections behind the project canvas: what the surface renders
 * when the user has chosen a sort/search/filter ("arranged"), and what it
 * renders otherwise ("default", saved pins plus one pins-aware grid).
 *
 * Both are pure functions of the level's folders, files and canvas items, so
 * the ordering rules the Sort dropdown promises can be asserted directly rather
 * than through the 2000-line component that used to hold them inline.
 */

/** Left/right inset used when wrapping the arranged + Clean Up grids. */
export const GRID_EDGE_PADDING = 24;
/**
 * Finder-style folder icon tile footprint (icon image + label). Folders share
 * the uniform icon-cell footprint with files so a mixed grid of folders + file
 * thumbnails aligns as one macOS-desktop icon view.
 */
export const FOLDER_ICON_W = CELL_W;
export const FOLDER_ICON_H = CELL_H;
/**
 * Auto-grid placement for unpinned folders (no canvas_items row). Folders fill
 * a row at the top-left before files' grid origin so they read as a header.
 */
export const FOLDER_GRID_ORIGIN_X = 80;
export const FOLDER_GRID_ORIGIN_Y = 80;
export const FOLDER_GRID_GUTTER = 24;
export const FOLDER_GRID_COLUMNS = 6;

export interface CanvasGridLayout {
  folderAreas: FolderIconAreaProps[];
  filePlacements: TilePlacement[];
}

export type CanvasSourceFilter = "all" | "generated" | "uploaded";

/**
 * Coarse content-kind label for the "Kind" sort — groups files by previewable
 * type so similar tiles cluster (matches the icon-cell rendering buckets).
 */
export function fileContentKind(file: ProjectFile): string {
  if (file.kind === "generated_artifact") return "generated";
  if (isImageProjectFile(file)) return "image";
  if (isHtmlProjectFile(file)) return "html";
  if (isMarkdownProjectFile(file)) return "markdown";
  if (file.kind === "link") return "link";
  return file.mimeType ?? "file";
}

export function toBytes(value: number | string | null | undefined): number | null {
  if (value == null) return null;
  const n = typeof value === "string" ? Number(value) : value;
  return Number.isFinite(n) ? n : null;
}

export interface ArrangedGridLayoutInput {
  folderIconAreas: FolderIconAreaProps[];
  folders: ProjectFolder[];
  displayPlacements: TilePlacement[];
  filesById: Map<string, ProjectFile>;
  /** Already trimmed and lowercased by the caller. */
  searchTrim: string;
  sourceFilter: CanvasSourceFilter;
  sortKey: AutoSortKey | "manual";
  sortDir: AutoSortDir;
  containerWidth: number;
}

/**
 * The layout the surface shows once a sort, a search or a source filter is
 * active: everything flows into one uniform grid in the chosen order, and no
 * saved pin survives — the user asked for an order, not for their positions.
 */
export function buildArrangedGridLayout(input: ArrangedGridLayoutInput): CanvasGridLayout {
  const {
    folderIconAreas,
    folders,
    displayPlacements,
    filesById,
    searchTrim,
    sourceFilter,
    sortKey,
    sortDir,
    containerWidth,
  } = input;

  // Folders: search-filtered (sourceFilter never hides folders).
  const visibleFolders = folderIconAreas.filter((a) => searchTrim === "" || a.name.toLowerCase().includes(searchTrim));
  // Files at this level: source-filter then search-filter.
  const visibleFiles = displayPlacements.filter((p) => {
    const file = filesById.get(p.fileId);
    if (!file) return false;
    if (sourceFilter === "generated" && file.kind !== "generated_artifact") return false;
    if (sourceFilter === "uploaded" && file.kind === "generated_artifact") return false;
    if (searchTrim !== "" && !file.name.toLowerCase().includes(searchTrim)) return false;
    return true;
  });

  const items: SortableItem[] = [];
  const folderById = new Map(folders.map((folder) => [folder.id, folder]));
  for (const a of visibleFolders) {
    // Real folders have a createdAt; only the synthetic generated-path folders
    // are genuinely timeless, and those fall back to the name tiebreak.
    items.push({
      id: a.id,
      kind: "folder",
      createdAt: folderById.get(a.id)?.createdAt ?? "",
      name: a.name,
      w: a.w,
      h: a.h,
    });
  }
  for (const p of visibleFiles) {
    const file = filesById.get(p.fileId);
    if (!file) continue;
    items.push({
      id: file.id,
      kind: "file",
      createdAt: file.createdAt,
      name: file.name,
      fileKind: fileContentKind(file),
      sizeBytes: toBytes(file.sizeBytes),
      updatedAt: file.updatedAt,
      w: p.w,
      h: p.h,
    });
  }

  // sortKey "manual" with an active search/filter: arrange by name so the
  // result reads as a tidy grid rather than scattered saved positions.
  const effectiveSortKey: AutoSortKey = sortKey === "manual" ? "name" : sortKey;
  // "Manual" means saved positions, so it carries no direction of its own —
  // its stored default is the one the LIST needs for the date column it falls
  // back to. Passing that through here would arrange a searching user's grid
  // reverse-alphabetically, so the effective key's natural direction wins.
  const placements = computeAutoSortedLayout(items, {
    slotWidth: CELL_W,
    slotHeight: CELL_H,
    sortKey: effectiveSortKey,
    ...(sortKey === "manual" ? {} : { sortDir }),
    maxRowWidth: Math.max(CELL_W, containerWidth - GRID_EDGE_PADDING * 2),
  });

  return projectPlacements(placements, folderIconAreas, () => 0, false);
}

export interface DefaultGridLayoutInput {
  folderIconAreas: FolderIconAreaProps[];
  folders: ProjectFolder[];
  displayPlacements: TilePlacement[];
  filesById: Map<string, ProjectFile>;
  canvasItems: CanvasItem[];
  containerWidth: number;
}

/**
 * The layout with no sort/search/filter active. Pinned items (real canvas_items
 * + synthetic Figma positions) keep their saved coords; every loose
 * folder/file flows into ONE uniform pins-aware grid that avoids the pinned
 * rects. This is the root-cause fix for the "two stacked auto-grids" chaos:
 * folders and files no longer use independent grids from the same origin.
 * Mirrors the arranged projection's folder/file split, but never moves a pinned
 * tile — so dragging one file pins it in place without scattering the rest. No
 * DB writes.
 */
export function buildDefaultGridLayout(input: DefaultGridLayoutInput): CanvasGridLayout {
  const { folderIconAreas, folders, displayPlacements, filesById, canvasItems, containerWidth } = input;

  const pinnedFolderIds = new Set<string>();
  for (const item of canvasItems) {
    if (item.itemKind === "folder") pinnedFolderIds.add(item.itemId);
  }
  const folderCreatedAt = new Map(folders.map((f) => [f.id, f.createdAt]));

  const items: LooseGridItem[] = [];
  for (const a of folderIconAreas) {
    const isPinned = pinnedFolderIds.has(a.id);
    items.push({
      id: a.id,
      kind: "folder",
      pinned: isPinned,
      ...(isPinned ? { x: a.x, y: a.y } : {}),
      w: a.w,
      h: a.h,
      createdAt: folderCreatedAt.get(a.id) ?? "",
    });
  }
  for (const p of displayPlacements) {
    items.push({
      id: p.fileId,
      kind: "file",
      pinned: p.pinned,
      ...(p.pinned ? { x: p.x, y: p.y } : {}),
      w: p.w,
      h: p.h,
      createdAt: filesById.get(p.fileId)?.createdAt ?? "",
    });
  }

  // Fall back to a ~6-column width before the surface is measured so the first
  // paint is already a grid (no single-column flash → tidy snap).
  const fallbackWidth = FOLDER_GRID_COLUMNS * (FOLDER_ICON_W + FOLDER_GRID_GUTTER);
  const placements = layoutLooseAroundPinned(items, {
    cellW: CELL_W,
    cellH: CELL_H,
    gap: GRID_EDGE_PADDING,
    padding: GRID_EDGE_PADDING,
    maxRowWidth: Math.max(CELL_W, (containerWidth || fallbackWidth) - GRID_EDGE_PADDING * 2),
  });

  const placementByFileId = new Map(displayPlacements.map((p) => [p.fileId, p]));
  return projectPlacements(placements, folderIconAreas, (id) => placementByFileId.get(id)?.z ?? 0, true);
}

/**
 * Both layouts end the same way: a placement list carrying only geometry is
 * folded back onto the folder areas it came from, and file placements are
 * rebuilt from it. `keepPinned` is what separates them — the arranged grid
 * reports every tile as unpinned because it deliberately ignores saved coords.
 */
function projectPlacements(
  placements: Array<{
    id: string;
    kind: "folder" | "file";
    x: number;
    y: number;
    w: number;
    h: number;
    pinned?: boolean;
  }>,
  folderIconAreas: FolderIconAreaProps[],
  zFor: (fileId: string) => number,
  keepPinned: boolean,
): CanvasGridLayout {
  const folderAreaById = new Map(folderIconAreas.map((a) => [a.id, a]));
  const folderAreas: FolderIconAreaProps[] = [];
  const filePlacements: TilePlacement[] = [];
  for (const p of placements) {
    if (p.kind === "folder") {
      const src = folderAreaById.get(p.id);
      if (src) folderAreas.push({ ...src, x: p.x, y: p.y, w: p.w, h: p.h });
    } else {
      filePlacements.push({
        fileId: p.id,
        x: p.x,
        y: p.y,
        w: p.w,
        h: p.h,
        z: zFor(p.id),
        pinned: keepPinned ? (p.pinned ?? false) : false,
      });
    }
  }
  return { folderAreas, filePlacements };
}
