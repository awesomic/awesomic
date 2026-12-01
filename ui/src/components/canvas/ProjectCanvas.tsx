import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type { CanvasItem, CanvasItemKind } from "@/api/canvas";
import { listCanvasItems, patchCanvasItem, pinCanvasItem } from "@/api/canvas";
import { type ProjectFile, updateFile } from "@/api/files";
import type { ProjectFolder } from "@/api/folders";
import { createLink } from "@/api/links";
import { CanvasShell } from "@/components/canvas/CanvasShell";
import { FileLayer } from "@/components/canvas/FileLayer";
import { type FolderIconAreaProps, FolderIconLayer } from "@/components/canvas/FolderIconLayer";
import {
  buildArrangedGridLayout,
  buildDefaultGridLayout,
  type CanvasGridLayout,
  FOLDER_GRID_COLUMNS,
  FOLDER_GRID_GUTTER,
  FOLDER_GRID_ORIGIN_X,
  FOLDER_GRID_ORIGIN_Y,
  FOLDER_ICON_H,
  FOLDER_ICON_W,
  GRID_EDGE_PADDING,
} from "@/components/canvas/project-canvas-grid-layout";
import { useUndoableFileDelete } from "@/components/canvas/use-undoable-file-delete";
import { FileDeleteDialog } from "@/components/files/FileDeleteDialog";
import { GetInfoDialog, type GetInfoTarget } from "@/components/files/GetInfoDialog";
import { EmptyProjectCanvas } from "@/components/project/EmptyProjectCanvas";
import { buildGeneratedFileTreeProjection, parseGeneratedFilePath } from "@/components/project/generated-file-tree";
import { ProjectFilePreviewModal } from "@/components/project/project-file-preview-modal";
import { isCanonicalVideoComposition } from "@/components/project/project-files-panel-data";
import { resolveProjectCanvasReadiness } from "@/components/project/project-files-readiness";
import { ConfirmDialog } from "@/components/ui";
import { useCanvasDrag } from "@/hooks/use-canvas-drag";
import { useFocusedFileRequest } from "@/hooks/use-focused-file-request";
import { useGridSelection } from "@/hooks/use-grid-selection";
import { useProjectFilesArchiveDownload } from "@/hooks/use-project-files-archive-download";
import { useUrlPaste } from "@/hooks/use-url-paste";
import { computeAutoSortedLayout, type SortableItem } from "@/lib/canvas-autosort";
import {
  CELL_H,
  CELL_W,
  composePlacements,
  getCanvasFileSize,
  type PersistCandidate,
  selectLooseLayoutToPersist,
} from "@/lib/canvas-layout";
import { copyFolderTree, duplicateFolderInPlace } from "@/lib/duplicate-folder";
import { expandFigmaFrames, readFigmaFrameVirtualMeta } from "@/lib/figma-virtual-files";
import { nextFolderName } from "@/lib/next-folder-name";
import { describeProjectFilesError } from "@/lib/project-files-errors";
import { clearProjectPathCache } from "@/lib/project-path-resolver";
import { copyFileToFolder, uploadFileToProject } from "@/lib/upload-file";
import { getProjectPositionsList, useFigmaFramePositionsStore } from "@/stores/figma-frame-positions-store";
import { useFilesNavStore } from "@/stores/files-nav-store";
import { useFoldersStore } from "@/stores/folders-store";

/**
 * The primary surface of `/projects/:id`. Fetches files + folders +
 * canvas_items on mount; composes `CanvasShell + FileLayer + FolderIconLayer`.
 * Files without a pinned canvas_items row auto-place into a grid.
 *
 * Finder-style folder: the surface is a fixed-scale, normally-scrolling area
 * (no zoom / pan). Folder creation + file upload + Clean Up live in the
 * FilesWorkspace toolbar via the files-nav store; navigation breadcrumbs live
 * in the page header / right-panel toolbar.
 */

export interface ProjectCanvasProps {
  projectId: string;
  onEmptyState?: () => void;
  /** Called after any file mutation (upload / paste-link / DESIGN.md seed)
   *  so the parent (ProjectPage drawer) can refresh its own files cache.
   *  Without this, drawer state drifts from canvas until reload (Codex
   *  /review round-3, 2026-04-22). */
  onFilesChanged?: () => void | Promise<void>;
  /** Optional shared upload manager owned by the page workspace. Keeping file
   *  selection/drop uploads on this path lets the Files shell show progress
   *  without duplicating upload state inside the grid. */
  onUploadFiles?: (files: File[], parentFolderId: string | null) => Promise<void>;
  /** Shared project-scoped catalog. The page workspace owns pagination so
   *  list/grid switches never start a second full-project request chain. */
  fileCatalog: {
    files: readonly ProjectFile[];
    ready: boolean;
    error: string | null;
    onRetry: () => void;
  };
  /** Route to a task (chat) — wired by the page shell which owns the router.
   *  Backs the preview modal's "Open latest" / run-history actions. */
  onOpenTask?: (taskId: string) => void;
  /** Route to a generated artifact's full preview — wired by the page shell.
   *  Backs the preview modal's "Full preview" button for generated artifacts. */
  onOpenFullPreview?: (taskId: string, sessionId: string, filePath: string) => void;
  onOpenTimeline?: () => void;
  /** "Edit with AI" handoff for surfaces without a live agent composer: create
   *  a chat in this project + navigate. Passed straight to the preview modal. */
  onEditWithAINavigate?: (projectId: string) => void;
  /** Start a fresh chat in this project from the empty-state CTA. Mirrors the
   *  page shell's "+" new-chat action. */
  onCreateChat?: () => void;
  /** Passive accent ring for the active generated task; does not open inspector. */
  highlightedFileId?: string | null;
  selectedFileId?: string | null;
  onSelectedFileChange?: (file: ProjectFile | null) => void;
  /** Viewer role gating. When false, all write affordances on the canvas
   *  (paste-to-create links, G-rubber-band folder create, drag, reparent,
   *  purpose edits, DESIGN.md saves) are hidden or no-op'd. The backend
   *  also rejects these writes via `withProjectAccess('edit')`; the UI
   *  flag prevents us from advertising capability we don't have (Codex
   *  /review round-6 — 2026-04-23). Defaults to true to preserve
   *  existing owner/editor behavior. */
  canEdit?: boolean;
}

const EMPTY_FOLDERS: ProjectFolder[] = [];
// Extra space added beyond the furthest tile so scrollbars leave breathing room.
const SURFACE_PADDING = 120;

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

function rectsOverlap(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

// First grid cell (row-major, in the folder auto-grid) that doesn't overlap any
// occupied tile. Keeps a freshly-created folder from stacking on top of an
// existing one (§27 review). Falls back to the grid origin if the scan can't
// find a slot (shouldn't happen within 200 rows).
// True when `candidateId` lives inside `rootId`'s subtree (or is `rootId`).
// Used to block dropping a folder into itself or one of its descendants, which
// would create a cycle (the backend rejects these too).
function isFolderInSubtree(folders: ProjectFolder[], candidateId: string, rootId: string): boolean {
  const parentById = new Map(folders.map((f) => [f.id, f.parentFolderId ?? null]));
  let cur: string | null = candidateId;
  // Bounded walk — guards against any accidental parent cycle in the data.
  for (let i = 0; cur && i <= folders.length; i++) {
    if (cur === rootId) return true;
    cur = parentById.get(cur) ?? null;
  }
  return false;
}

function findFreeGridSlot(occupied: Rect[], columns: number): { x: number; y: number } {
  for (let row = 0; row < 200; row++) {
    for (let col = 0; col < columns; col++) {
      const x = FOLDER_GRID_ORIGIN_X + col * (FOLDER_ICON_W + FOLDER_GRID_GUTTER);
      const y = FOLDER_GRID_ORIGIN_Y + row * (FOLDER_ICON_H + FOLDER_GRID_GUTTER);
      const cand: Rect = { x, y, w: FOLDER_ICON_W, h: FOLDER_ICON_H };
      if (!occupied.some((r) => rectsOverlap(cand, r))) return { x, y };
    }
  }
  return { x: FOLDER_GRID_ORIGIN_X, y: FOLDER_GRID_ORIGIN_Y };
}

// First free uniform cell adjacent to `origin` — scans right, then below, then
// diagonally/left at increasing distance — so a duplicate lands beside its
// source instead of jumping to the grid origin (§27 review #6).
function findFreeSlotNear(origin: Rect, occupied: Rect[]): { x: number; y: number } {
  const stepX = FOLDER_ICON_W + FOLDER_GRID_GUTTER;
  const stepY = FOLDER_ICON_H + FOLDER_GRID_GUTTER;
  for (let radius = 1; radius <= 200; radius++) {
    const candidates = [
      { x: origin.x + radius * stepX, y: origin.y },
      { x: origin.x, y: origin.y + radius * stepY },
      { x: origin.x + radius * stepX, y: origin.y + radius * stepY },
      { x: origin.x - radius * stepX, y: origin.y },
    ];
    for (const c of candidates) {
      if (c.x < 0 || c.y < 0) continue;
      const cand: Rect = { x: c.x, y: c.y, w: FOLDER_ICON_W, h: FOLDER_ICON_H };
      if (!occupied.some((r) => rectsOverlap(cand, r))) return { x: c.x, y: c.y };
    }
  }
  return { x: origin.x + stepX, y: origin.y };
}

// Surface coords = client point relative to the scrollable container, plus the
// container's scroll offset (tiles are absolutely positioned inside a sized,
// non-transformed surface, so there's no zoom/pan term anymore).
function screenPointToCanvasPoint(
  point: { clientX: number; clientY: number },
  container: HTMLDivElement | null,
): { x: number; y: number } | null {
  if (!container) return null;
  const bounds = container.getBoundingClientRect();
  return {
    x: point.clientX - bounds.left + container.scrollLeft,
    y: point.clientY - bounds.top + container.scrollTop,
  };
}

export function ProjectCanvas({
  projectId,
  onEmptyState,
  onFilesChanged,
  onUploadFiles,
  fileCatalog,
  onOpenTask,
  onOpenFullPreview,
  onOpenTimeline,
  onEditWithAINavigate,
  onCreateChat,
  highlightedFileId = null,
  selectedFileId = null,
  onSelectedFileChange,
  canEdit = true,
}: ProjectCanvasProps) {
  const [files, setFiles] = useState<ProjectFile[]>(() => [...fileCatalog.files]);
  const [canvasItems, setCanvasItems] = useState<CanvasItem[]>([]);
  // Finder navigation: null = project root. Lifted to a (non-persisted) store
  // so the page header / toolbar can read + drive it (breadcrumb + chrome).
  const storedLocation = useFilesNavStore((s) => s.location);
  const bindProject = useFilesNavStore((s) => s.bindProject);
  const navigateToRealFolder = useFilesNavStore((s) => s.navigateToRealFolder);
  const navigateToVirtualPath = useFilesNavStore((s) => s.navigateToVirtualPath);
  const registerActions = useFilesNavStore((s) => s.registerActions);
  const beginLocationMutation = useFilesNavStore((s) => s.beginLocationMutation);
  const endLocationMutation = useFilesNavStore((s) => s.endLocationMutation);
  const currentFolderId = storedLocation?.projectId === projectId ? storedLocation.realFolderId : null;
  const virtualPath = storedLocation?.projectId === projectId ? storedLocation.virtualPath : [];
  const isVirtualLocation = virtualPath.length > 0;
  // Finder search / sort / filter — drive a live (non-persisted) arrangement
  // of the icon grid (§27 Phase 3).
  const search = useFilesNavStore((s) => s.search);
  const sortKey = useFilesNavStore((s) => s.sortKey);
  const sortDir = useFilesNavStore((s) => s.sortDir);
  const sourceFilter = useFilesNavStore((s) => s.sourceFilter);
  const folders = useFoldersStore((s) => s.byProject[projectId]) ?? EMPTY_FOLDERS;
  const canvasReadiness = resolveProjectCanvasReadiness({
    catalogReady: fileCatalog.ready,
    fileCount: files.length,
    folderCount: folders.length,
    canEdit,
  });
  const canWriteToLocation = canvasReadiness.canWrite && !isVirtualLocation;
  const fetchFolders = useFoldersStore((s) => s.fetchFolders);
  const createFolderInStore = useFoldersStore((s) => s.createFolder);
  // File opened in the Quick Look-style preview modal (double-click). Shared
  // with the list view so both surfaces open the same modal (§ consolidation).
  const [openFile, setOpenFile] = useState<ProjectFile | null>(null);
  // A just-created folder to start in inline-rename mode (macOS Finder pattern).
  const [pendingRenameFolderId, setPendingRenameFolderId] = useState<string | null>(null);
  // Single-click selects (highlight only); double-click opens. Tracks the
  // grid cell highlighted by a single click independent of the open modal.
  // macOS-desktop multi-selection (files + folders). Keys are `file:<id>` /
  // `folder:<id>`. Drives the selected-tile highlight, the marquee, and the
  // Cmd+C/Cmd+V copy target.
  const selection = useGridSelection();
  // Rubber-band (marquee) rectangle in canvas coords while dragging on empty
  // surface; null when not marquee-selecting.
  const [marquee, setMarquee] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const marqueeRef = useRef<{ startX: number; startY: number; moved: boolean; additive: boolean } | null>(null);
  // Detaches the in-flight marquee's window listeners; cleared on pointerup or
  // component unmount so a mid-drag unmount can't leak them.
  const marqueeTeardownRef = useRef<(() => void) | null>(null);
  // File ids stashed by Cmd+C, pasted into a folder by Cmd+V.
  const copyBufferRef = useRef<string[]>([]);
  // Highlight + DnD state for OS-file drops onto the populated grid.
  const [isFileDragActive, setIsFileDragActive] = useState(false);
  const [infoTarget, setInfoTarget] = useState<GetInfoTarget | null>(null);
  const [filePendingDelete, setFilePendingDelete] = useState<ProjectFile | null>(null);
  // Folder + bulk-file deletion confirm at the canvas root (NOT per-tile): a
  // ConfirmDialog rendered inside a tile, within the transformed canvas wrapper,
  // is unreliable to click. A single top-level dialog mirrors FileDeleteDialog.
  const [pendingDelete, setPendingDelete] = useState<
    { kind: "folder"; id: string; name: string } | { kind: "bulk"; files: ProjectFile[]; folderIds: string[] } | null
  >(null);
  const renameFolderInStore = useFoldersStore((s) => s.renameFolder);
  const moveFolderInStore = useFoldersStore((s) => s.moveFolder);
  const deleteFolderInStore = useFoldersStore((s) => s.deleteFolder);
  const currentProjectIdRef = useRef(projectId);
  currentProjectIdRef.current = projectId;
  const { deleteFileBusy, handleConfirmDeleteFile, handleDeleteSelection, resetDeleteFileBusy } = useUndoableFileDelete(
    {
      projectId,
      canEdit,
      currentProjectIdRef,
      filePendingDelete,
      setFilePendingDelete,
      openFile,
      setOpenFile,
      canvasItems,
      setCanvasItems,
      setFiles,
      beginLocationMutation,
      endLocationMutation,
      deleteFolder: deleteFolderInStore,
      fetchFolders,
      clearSelection: selection.clear,
      onFilesChanged,
      onSelectedFileChange,
    },
  );
  const canvasContainerRef = useRef<HTMLDivElement | null>(null);
  const canvasSurfaceRef = useRef<HTMLDivElement | null>(null);
  // Tiles render at a fixed 1:1 scale — no zoom, so drag deltas map directly.
  const dragScale = 1;
  // Live width of the scrollable surface. Drives the arranged (sort/filter)
  // and Clean Up grids so they wrap to the visible width instead of a fixed
  // column count — otherwise sorting collapses tiles into a narrow block while
  // manual positions span the full width (§27 review).
  const [containerWidth, setContainerWidth] = useState(0);
  useEffect(() => {
    const el = canvasContainerRef.current;
    if (!el) return;
    const update = () => setContainerWidth(el.clientWidth);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    let cancelled = false;
    // Reset files + canvas state on every projectId change so we never
    // render the previous project's content under a new URL while the
    // shared catalog updates (Codex /review round-33 — 2026-04-23, critical).
    setFiles([]);
    setCanvasItems([]);
    bindProject(projectId);
    setOpenFile(null);
    setFilePendingDelete(null);
    resetDeleteFileBusy();
    setPendingDelete(null);
    // Cancel any layout PATCH/POST debounces queued for the previous
    // project — without this, a drag committed on project A can still
    // fire a /canvas/items write after the user has navigated to
    // project B. Writes are scoped to `projectId` captured in the
    // closure, so leaking them writes to the wrong project.
    for (const t of pendingTimers.current.values()) clearTimeout(t);
    pendingTimers.current.clear();
    // Files come from the parent workspace's single paginated catalog.
    // Canvas layout stays auxiliary and may degrade to synthetic placement.
    listCanvasItems(projectId)
      .then((items) => {
        if (!cancelled) setCanvasItems(items);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          toast.error(`Couldn't load canvas layout (using default placement): ${describeProjectFilesError(err)}`);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, bindProject, resetDeleteFileBusy]);

  useEffect(() => {
    const nextFiles = [...fileCatalog.files];
    setFiles(nextFiles);
    setOpenFile((current) => {
      if (!current) return null;
      const refreshed = nextFiles.find((file) => file.id === current.id);
      return refreshed ?? (fileCatalog.ready ? null : current);
    });
  }, [fileCatalog.files, fileCatalog.ready]);

  useFocusedFileRequest(projectId, "grid", files, fileCatalog.ready, setOpenFile);

  useEffect(() => {
    if (!selectedFileId) return;
    const selected = files.find((file) => file.id === selectedFileId);
    if (selected && openFile?.id !== selected.id) setOpenFile(selected);
  }, [files, openFile?.id, selectedFileId]);

  const handlePastedUrl = useCallback(
    async (url: string) => {
      // Viewer role: paste-to-create is a write. No-op silently so we
      // don't advertise capability the backend will reject.
      if (!canEdit) return;
      try {
        const link = await createLink(projectId, { url });
        setFiles((prev) => [link, ...prev]);
        onFilesChanged?.();
      } catch (err) {
        toast.error(`Couldn't save link: ${describeProjectFilesError(err)}`);
      }
    },
    [projectId, onFilesChanged, canEdit],
  );
  useUrlPaste(handlePastedUrl, Boolean(projectId) && canWriteToLocation);

  // Phase 4: virtualize Figma rows — each cached frame becomes its own tile
  // on the canvas. `files` (real DB rows) stays the source of truth for
  // DB-touching paths (drag commit, inspector, delete); `displayFiles`
  // (expanded) drives layout + rendering only.
  const displayFiles = useMemo(() => expandFigmaFrames(files), [files]);
  const generatedPathProjection = useMemo(
    () =>
      buildGeneratedFileTreeProjection({
        location: { projectId, realFolderId: currentFolderId, virtualPath },
        folders,
        files: displayFiles,
      }),
    [currentFolderId, displayFiles, folders, projectId, virtualPath],
  );
  const levelDisplayFiles = useMemo(
    () => generatedPathProjection.files.map((entry) => entry.file),
    [generatedPathProjection.files],
  );
  const displayNames = useMemo(
    () => new Map(generatedPathProjection.files.map((entry) => [entry.file.id, entry.displayName])),
    [generatedPathProjection.files],
  );

  // Per-device positions for virtual frame tiles (localStorage-backed). Real
  // canvas_items can't store them — virtual ids have no project_files row,
  // so the FK would reject. On mount we synthesise canvas_items entries from
  // the saved positions so composePlacements lays the tiles where the user
  // last dropped them. (Phase 4 feedback 2026-05-17.)
  //
  // Subscribe to the raw map and derive in useMemo. Returning a fresh array
  // from the selector triggers Zustand's getSnapshot infinite-loop check
  // (AGENTS.md § Conditional gotchas).
  const figmaPositionsByKey = useFigmaFramePositionsStore((s) => s.positionsByKey);
  const projectFramePositions = useMemo(
    () => getProjectPositionsList(figmaPositionsByKey, projectId),
    [figmaPositionsByKey, projectId],
  );
  const effectiveCanvasItems = useMemo(() => {
    if (projectFramePositions.length === 0) return canvasItems;
    const existing = new Set(canvasItems.map((it) => `${it.itemKind}:${it.itemId}`));
    const synthetic: CanvasItem[] = [];
    const epoch = new Date(0).toISOString();
    for (const p of projectFramePositions) {
      if (existing.has(`file:${p.tileId}`)) continue;
      synthetic.push({
        id: `virtual-figma:file:${p.tileId}`,
        projectId,
        itemKind: "file",
        itemId: p.tileId,
        x: p.x,
        y: p.y,
        w: 240,
        h: 200,
        z: 0,
        rotation: 0,
        locked: false,
        createdAt: epoch,
        updatedAt: epoch,
      });
    }
    return synthetic.length > 0 ? [...canvasItems, ...synthetic] : canvasItems;
  }, [canvasItems, projectFramePositions, projectId]);

  // Uniform icon cells — every file lands in the same CELL_W×CELL_H footprint,
  // so there's no per-kind measured-height override anymore.
  const displayPlacements = useMemo(
    () => composePlacements(levelDisplayFiles, isVirtualLocation ? [] : effectiveCanvasItems, currentFolderId),
    [currentFolderId, effectiveCanvasItems, isVirtualLocation, levelDisplayFiles],
  );

  // Direct-child count per folder (files + subfolders). Drives the empty vs
  // filled folder icon. Uses real `files` (not the figma-expanded display
  // list) so a single Figma chat row counts as one child, matching the
  // reparent + delete semantics that operate on DB rows.
  const childCountByFolderId = useMemo(() => {
    const counts = new Map<string, number>();
    const bump = (folderId: string | null) => {
      if (folderId == null) return;
      counts.set(folderId, (counts.get(folderId) ?? 0) + 1);
    };
    for (const f of files) bump(f.parentFolderId ?? null);
    for (const fo of folders) bump(fo.parentFolderId ?? null);
    return counts;
  }, [files, folders]);

  // ── Drag persistence (T2.5) ────────────────────────────────────────
  // Single in-flight commit per (kind, itemId) is fine — debounce is
  // applied via a 300ms trailing timer keyed on the same coordinates so
  // rapid re-drags collapse into one PATCH.
  const fileRectByIdRef = useRef(new Map<string, { x: number; y: number; w: number; h: number }>());
  const folderAreaById = useRef(new Map<string, { x: number; y: number; w: number; h: number }>());
  const canvasItemByKey = useMemo(() => {
    const map = new Map<string, CanvasItem>();
    for (const item of effectiveCanvasItems) {
      if (item.id.startsWith("optimistic:")) continue;
      if (item.id.startsWith("virtual-figma:")) continue;
      map.set(`${item.itemKind}:${item.itemId}`, item);
    }
    return map;
  }, [effectiveCanvasItems]);
  // Split into optimistic (sync) + server (debounced) halves. Running the
  // optimistic state update synchronously on pointerup means the tile
  // jumps to its new resting position the same React frame the drag
  // offset clears — no 300ms snap-back (review-1 P1 #4).
  const computeNextRect = useCallback((kind: CanvasItemKind, itemId: string, dx: number, dy: number) => {
    const baseRect =
      kind === "file"
        ? fileRectByIdRef.current.get(itemId)
        : kind === "folder"
          ? folderAreaById.current.get(itemId)
          : undefined;
    if (!baseRect) return null;
    return { nextX: baseRect.x + dx, nextY: baseRect.y + dy, w: baseRect.w, h: baseRect.h };
  }, []);

  const applyOptimisticMove = useCallback(
    (kind: CanvasItemKind, itemId: string, nextX: number, nextY: number, w: number, h: number) => {
      const existing = canvasItemByKey.get(`${kind}:${itemId}`);
      if (existing) {
        setCanvasItems((prev) => prev.map((it) => (it.id === existing.id ? { ...it, x: nextX, y: nextY, w, h } : it)));
        return;
      }
      setCanvasItems((prev) => [
        ...prev.filter((it) => !(it.itemKind === kind && it.itemId === itemId)),
        {
          id: `optimistic:${kind}:${itemId}`,
          projectId,
          itemKind: kind,
          itemId,
          x: nextX,
          y: nextY,
          w,
          h,
          z: 0,
          rotation: 0,
          locked: false,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ]);
    },
    [canvasItemByKey, projectId],
  );

  const commitServer = useCallback(
    async (kind: CanvasItemKind, itemId: string, rect: { nextX: number; nextY: number; w: number; h: number }) => {
      const existing = canvasItemByKey.get(`${kind}:${itemId}`);
      try {
        if (existing) {
          const updated = await patchCanvasItem(existing.id, { x: rect.nextX, y: rect.nextY, w: rect.w, h: rect.h });
          setCanvasItems((prev) => prev.map((it) => (it.id === updated.id ? updated : it)));
        } else {
          const created = await pinCanvasItem(projectId, {
            itemKind: kind,
            itemId,
            x: rect.nextX,
            y: rect.nextY,
            w: rect.w,
            h: rect.h,
          });
          setCanvasItems((prev) => [
            ...prev.filter((it) => it.id !== created.id && !(it.itemKind === kind && it.itemId === itemId)),
            created,
          ]);
        }
      } catch (err) {
        toast.error(`Couldn't save layout: ${describeProjectFilesError(err)}`);
      }
    },
    [canvasItemByKey, projectId],
  );

  // Trailing 300ms debounce per (kind, itemId) — rapid re-drags collapse
  // into one server PATCH. Optimistic state already applied synchronously.
  const pendingTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(
    () => () => {
      for (const t of pendingTimers.current.values()) clearTimeout(t);
      pendingTimers.current.clear();
    },
    [],
  );

  // File drag → folder drop: when the drag ends with the file's centre over
  // a folder rect, reparent (PATCH parent_folder_id) instead of persisting
  // root-canvas coords. Pointer deltas are converted through the active
  // canvas zoom before hit-testing.
  const findFolderAt = useCallback(
    (px: number, py: number): string | null => {
      for (const f of folderAreaById.current.entries()) {
        const [id, r] = f;
        if (px >= r.x && px <= r.x + r.w && py >= r.y && py <= r.y + r.h) return id;
      }
      return null;
    },
    // folderAreaById is a ref; reads are always fresh.
    [],
  );

  const reparentFile = useCallback(
    async (fileId: string, nextFolderId: string | null) => {
      if (!canEdit) return;
      beginLocationMutation();
      // Functional updates so reparenting MANY files in one drag composes —
      // a plain `setFiles(value)` per call would let each (stale-closure) write
      // clobber the others, leaving only the last file actually moved (§27
      // multi-drag bug). On failure we revert just this file.
      let previousFile: ProjectFile | null = null;
      setFiles((prev) => {
        previousFile = prev.find((f) => f.id === fileId) ?? null;
        return prev.map((f) => (f.id === fileId ? { ...f, parentFolderId: nextFolderId } : f));
      });
      try {
        const updated = await updateFile(fileId, { parentFolderId: nextFolderId });
        clearProjectPathCache(updated.projectId);
        setFiles((prev) => prev.map((f) => (f.id === fileId ? updated : f)));
        onFilesChanged?.();
      } catch (err) {
        setFiles((prev) => prev.map((f) => (f.id === fileId && previousFile ? previousFile : f)));
        toast.error(`Couldn't move file: ${describeProjectFilesError(err)}`);
      } finally {
        endLocationMutation();
      }
    },
    [beginLocationMutation, endLocationMutation, onFilesChanged, canEdit],
  );

  const reparentFolder = useCallback(
    async (folderId: string, nextParentFolderId: string | null) => {
      if (!canEdit) return;
      beginLocationMutation();
      try {
        await moveFolderInStore(projectId, folderId, nextParentFolderId);
      } catch (err) {
        toast.error(`Couldn't move folder: ${describeProjectFilesError(err)}`);
      } finally {
        endLocationMutation();
      }
    },
    [beginLocationMutation, endLocationMutation, projectId, moveFolderInStore, canEdit],
  );

  const onDragCommit = useCallback(
    (kind: CanvasItemKind, itemId: string, dx: number, dy: number, dropPoint: { clientX: number; clientY: number }) => {
      if (!canEdit) return;
      const rect = computeNextRect(kind, itemId, dx, dy);
      if (!rect) return;

      // Virtual figma frame tiles aren't backed by project_files rows, so
      // they can't be reparented into a folder OR persisted via canvas_items.
      // Apply the optimistic move + persist position to localStorage. Pin is
      // NOT triggered here — that lives in FigmaFrameTile's checkbox overlay
      // so a casual drag-to-arrange doesn't silently mutate the chat row.
      if (kind === "file") {
        const displayFile = displayFiles.find((f) => f.id === itemId);
        const meta = displayFile ? readFigmaFrameVirtualMeta(displayFile) : null;
        if (displayFile && meta) {
          applyOptimisticMove(kind, itemId, rect.nextX, rect.nextY, rect.w, rect.h);
          useFigmaFramePositionsStore.getState().setPosition(projectId, itemId, rect.nextX, rect.nextY);
          return;
        }
      }

      // Move group: when the dragged tile is part of a multi-selection the
      // whole selection moves together (macOS desktop); otherwise just the
      // dragged tile.
      const draggedKey = `${kind}:${itemId}`;
      const group =
        selection.selected.size > 1 && selection.selected.has(draggedKey) ? [...selection.selected] : [draggedKey];

      const scheduleCommit = (
        gKind: CanvasItemKind,
        gId: string,
        gRect: { nextX: number; nextY: number; w: number; h: number },
      ) => {
        applyOptimisticMove(gKind, gId, gRect.nextX, gRect.nextY, gRect.w, gRect.h);
        const key = `${gKind}:${gId}`;
        const existing = pendingTimers.current.get(key);
        if (existing) clearTimeout(existing);
        const timer = setTimeout(() => {
          pendingTimers.current.delete(key);
          void commitServer(gKind, gId, gRect);
        }, 300);
        pendingTimers.current.set(key, timer);
      };

      // First manual drag on the default grid "freezes" the tidy layout: pin
      // every loose sibling at its current grid coords so it doesn't re-flow
      // while the dragged tile moves. The dragged group is committed below at
      // its new coords; virtual Figma frames aren't canvas_items so they're
      // excluded. Self-limiting — once frozen, siblings are pinned and the
      // selector returns nothing on later drags.
      const arrangedNow = sortKey !== "manual" || search.trim() !== "" || sourceFilter !== "all";
      if (!arrangedNow) {
        const excludeKeys = new Set<string>(group);
        for (const f of displayFiles) {
          if (readFigmaFrameVirtualMeta(f)) excludeKeys.add(`file:${f.id}`);
        }
        const candidates: PersistCandidate[] = [];
        for (const [id, r] of folderAreaById.current.entries()) {
          candidates.push({
            key: `folder:${id}`,
            kind: "folder",
            id,
            x: r.x,
            y: r.y,
            w: r.w,
            h: r.h,
            pinned: canvasItemByKey.has(`folder:${id}`),
          });
        }
        for (const [id, r] of fileRectByIdRef.current.entries()) {
          candidates.push({
            key: `file:${id}`,
            kind: "file",
            id,
            x: r.x,
            y: r.y,
            w: r.w,
            h: r.h,
            pinned: canvasItemByKey.has(`file:${id}`),
          });
        }
        for (const c of selectLooseLayoutToPersist(candidates, { excludeKeys })) {
          scheduleCommit(c.kind, c.id, { nextX: c.x, nextY: c.y, w: c.w, h: c.h });
        }
      }

      const cursor = screenPointToCanvasPoint(dropPoint, canvasContainerRef.current);
      const targetFolderId = cursor ? findFolderAt(cursor.x, cursor.y) : null;

      // Dropped over a folder → reparent every group item into it (files
      // always; folders unless self / descendant). Skips the canvas-items PATCH.
      if (targetFolderId) {
        let reparentedAny = false;
        for (const gKey of group) {
          if (gKey.startsWith("file:")) {
            const id = gKey.slice(5);
            const f = files.find((x) => x.id === id);
            if (f && f.parentFolderId !== targetFolderId) {
              void reparentFile(id, targetFolderId);
              reparentedAny = true;
            }
          } else {
            const id = gKey.slice(7);
            if (id !== targetFolderId && !isFolderInSubtree(folders, targetFolderId, id)) {
              const fo: ProjectFolder | undefined = folders.find((x) => x.id === id);
              if ((fo?.parentFolderId ?? null) !== targetFolderId) {
                void reparentFolder(id, targetFolderId);
                reparentedAny = true;
              }
            }
          }
        }
        if (reparentedAny) return;
        // Nothing valid to reparent (e.g. a folder dropped on itself) → fall
        // through to a position commit so the tile doesn't get stuck.
      }

      // Reposition: shift every group item by the same (dx, dy) and persist.
      for (const gKey of group) {
        const gKind: CanvasItemKind = gKey.startsWith("file:") ? "file" : "folder";
        const gId = gKind === "file" ? gKey.slice(5) : gKey.slice(7);
        const gRect = computeNextRect(gKind, gId, dx, dy);
        if (!gRect) continue;
        // A file repositioned at the current level but carrying a stale parent
        // gets reparented home (single-drag edge case, preserved).
        if (gKind === "file" && !targetFolderId) {
          const f = files.find((x) => x.id === gId);
          if (f && (f.parentFolderId ?? null) !== currentFolderId) void reparentFile(gId, currentFolderId);
        }
        scheduleCommit(gKind, gId, gRect);
      }
    },
    [
      computeNextRect,
      displayFiles,
      files,
      folders,
      findFolderAt,
      applyOptimisticMove,
      commitServer,
      reparentFile,
      reparentFolder,
      selection.selected,
      canEdit,
      currentFolderId,
      projectId,
      sortKey,
      search,
      sourceFilter,
      canvasItemByKey,
    ],
  );
  const dragController = useCanvasDrag({ onCommit: onDragCommit });
  // A tile follows the drag when it's the one being dragged OR when it's part
  // of the active multi-selection that the dragged (also-selected) tile belongs
  // to — so the whole selection moves together (macOS desktop).
  const tandemFollows = useCallback(
    (key: string) => {
      const off = dragController.dragOffset;
      if (!off) return false;
      return selection.selected.has(`${off.itemKind}:${off.itemId}`) && selection.selected.has(key);
    },
    [dragController, selection.selected],
  );
  const getFileDragOffset = useCallback(
    (fileId: string) =>
      dragController.isDragging("file", fileId) || tandemFollows(`file:${fileId}`) ? dragController.dragOffset : null,
    [dragController, tandemFollows],
  );
  const getFolderDragOffset = useCallback(
    (folderId: string) =>
      dragController.isDragging("folder", folderId) || tandemFollows(`folder:${folderId}`)
        ? dragController.dragOffset
        : null,
    [dragController, tandemFollows],
  );
  const onBeginFileDrag = useCallback(
    (fileId: string, e: React.PointerEvent) => dragController.beginDrag("file", fileId, e),
    [dragController],
  );
  const onBeginFolderDrag = useCallback(
    (folderId: string, e: React.PointerEvent) => dragController.beginDrag("folder", folderId, e),
    [dragController],
  );
  // Map current-level folders → Finder icon-tile rects. Pinned coords come
  // from canvas_items (itemKind='folder'); folders without a pin auto-place
  // in a stable 6-column grid at the top-left so a just-created folder always
  // gets a visible slot. Icon tiles are a FIXED size (no auto-expand).
  const folderIconAreas = useMemo<FolderIconAreaProps[]>(() => {
    const byFolderId = new Map<string, CanvasItem>();
    for (const item of canvasItems) {
      if (item.itemKind === "folder") byFolderId.set(item.itemId, item);
    }
    const levelFolders: Array<
      | { kind: "real"; id: string; name: string }
      | { kind: "virtual"; id: string; name: string; path: readonly string[]; childCount: number }
    > = [
      ...generatedPathProjection.realFolders.map((folder) => ({
        kind: "real" as const,
        id: folder.id,
        name: folder.name,
      })),
      ...generatedPathProjection.virtualFolders.map((folder) => ({
        kind: "virtual" as const,
        id: folder.id,
        name: folder.label,
        path: folder.path,
        childCount: folder.children.length,
      })),
    ];
    let gridIndex = 0;
    return levelFolders.map((folder) => {
      const item = folder.kind === "real" ? byFolderId.get(folder.id) : undefined;
      let x: number;
      let y: number;
      if (item) {
        x = item.x;
        y = item.y;
      } else {
        const col = gridIndex % FOLDER_GRID_COLUMNS;
        const row = Math.floor(gridIndex / FOLDER_GRID_COLUMNS);
        x = FOLDER_GRID_ORIGIN_X + col * (FOLDER_ICON_W + FOLDER_GRID_GUTTER);
        y = FOLDER_GRID_ORIGIN_Y + row * (FOLDER_ICON_H + FOLDER_GRID_GUTTER);
        gridIndex += 1;
      }
      return {
        id: folder.id,
        name: folder.name,
        x,
        y,
        w: FOLDER_ICON_W,
        h: FOLDER_ICON_H,
        childCount: folder.kind === "real" ? (childCountByFolderId.get(folder.id) ?? 0) : folder.childCount,
        ...(folder.kind === "virtual" ? { virtualPath: folder.path } : {}),
      };
    });
  }, [canvasItems, childCountByFolderId, generatedPathProjection.realFolders, generatedPathProjection.virtualFolders]);

  // ── Finder search / sort / filter (§27 Phase 3) ────────────────────
  //
  // When any of search/sort/filter is non-neutral we compute ONE combined
  // layout (folders-first, then files) via `computeAutoSortedLayout` and use it
  // for THIS render only — positions are NOT persisted (unlike Clean Up). When
  // everything is neutral we keep the saved-position behaviour untouched, so
  // drag-to-reposition + drag-into-folder still work as before.
  const searchTrim = search.trim().toLowerCase();
  const isArranged = sortKey !== "manual" || searchTrim !== "" || sourceFilter !== "all";

  const filesById = useMemo(() => new Map(levelDisplayFiles.map((f) => [f.id, f])), [levelDisplayFiles]);

  const arranged = useMemo<CanvasGridLayout | null>(
    () =>
      isArranged
        ? buildArrangedGridLayout({
            folderIconAreas,
            folders,
            displayPlacements,
            filesById,
            searchTrim,
            sourceFilter,
            sortKey,
            sortDir,
            containerWidth,
          })
        : null,
    [
      isArranged,
      folderIconAreas,
      folders,
      displayPlacements,
      filesById,
      searchTrim,
      sourceFilter,
      sortKey,
      sortDir,
      containerWidth,
    ],
  );

  const defaultLayout = useMemo<CanvasGridLayout | null>(
    () =>
      isArranged
        ? null
        : buildDefaultGridLayout({
            folderIconAreas,
            folders,
            displayPlacements,
            filesById,
            canvasItems,
            containerWidth,
          }),
    [isArranged, folderIconAreas, displayPlacements, filesById, folders, canvasItems, containerWidth],
  );

  const effectiveFolderAreas = arranged ? arranged.folderAreas : (defaultLayout?.folderAreas ?? folderIconAreas);
  const effectiveFilePlacements = arranged
    ? arranged.filePlacements
    : (defaultLayout?.filePlacements ?? displayPlacements);
  const noItemsMatch = isArranged && effectiveFolderAreas.length === 0 && effectiveFilePlacements.length === 0;

  // File rect ref drives drag base-coords for files (folder children no longer
  // live inside cards, so only top-level placements feed it). In arranged mode
  // the ref tracks the computed positions so an (uncommon) drag starts from
  // where the tile visually sits.
  useEffect(() => {
    const map = new Map<string, { x: number; y: number; w: number; h: number }>();
    for (const p of effectiveFilePlacements) map.set(p.fileId, { x: p.x, y: p.y, w: p.w, h: p.h });
    fileRectByIdRef.current = map;
  }, [effectiveFilePlacements]);

  // Sync mutation-capable REAL folder geometry after render so commitMove +
  // folder hit-testing can read base coords. Virtual folders still render via
  // effectiveFolderAreas, but their synthetic IDs must never reach canvas-item
  // persistence or reparenting endpoints.
  useEffect(() => {
    folderAreaById.current = new Map(
      effectiveFolderAreas
        .filter((folderArea) => !folderArea.virtualPath)
        .map((folderArea) => [folderArea.id, { x: folderArea.x, y: folderArea.y, w: folderArea.w, h: folderArea.h }]),
    );
  }, [effectiveFolderAreas]);

  // Live drop-target highlight: while a file is being dragged, project its
  // centre onto the folder icon rects and highlight the one it's over.
  const dropTargetFolderId = useMemo<string | null>(() => {
    const off = dragController.dragOffset;
    // Highlight a folder under the cursor for BOTH a dragged file and a dragged
    // folder. For a folder drag, never highlight itself or one of its own
    // descendants (a cycle the drop would reject).
    if (!off || (off.itemKind !== "file" && off.itemKind !== "folder")) return null;
    const draggingFolderId = off.itemKind === "folder" ? off.itemId : null;
    const cursor = screenPointToCanvasPoint(off, canvasContainerRef.current);
    if (!cursor) return null;
    for (const area of effectiveFolderAreas) {
      if (area.virtualPath) continue;
      if (draggingFolderId && (area.id === draggingFolderId || isFolderInSubtree(folders, area.id, draggingFolderId))) {
        continue;
      }
      if (cursor.x >= area.x && cursor.x <= area.x + area.w && cursor.y >= area.y && cursor.y <= area.y + area.h) {
        return area.id;
      }
    }
    return null;
  }, [dragController.dragOffset, effectiveFolderAreas, folders]);

  const handleOpenFolder = useCallback(
    (folder: FolderIconAreaProps) => {
      if (folder.virtualPath) {
        navigateToVirtualPath(projectId, currentFolderId, folder.virtualPath);
        return;
      }
      navigateToRealFolder(projectId, folder.id);
    },
    [currentFolderId, navigateToRealFolder, navigateToVirtualPath, projectId],
  );

  useEffect(() => {
    if (fileCatalog.ready && files.length === 0 && canvasItems.length === 0) onEmptyState?.();
  }, [fileCatalog.ready, files.length, canvasItems.length, onEmptyState]);

  const handleRenameFolder = useCallback(
    async (folderId: string, newName: string) => {
      if (!canEdit) return;
      try {
        await renameFolderInStore(projectId, folderId, newName);
      } catch (err) {
        toast.error(`Couldn't rename folder: ${describeProjectFilesError(err)}`);
      }
    },
    [projectId, renameFolderInStore, canEdit],
  );

  // Pin a freshly-created copy next to its original so a duplicate reads as
  // "beside the source", not auto-placed at the grid origin / top of the list
  // (§27 review #6). Reads the original's live rect from the synced layout refs,
  // optimistically positions the copy, then best-effort persists the pin (the
  // canvas_items endpoint is root-only, so inside a folder the optimistic
  // position carries the session — same contract as Clean Up).
  const pinCopyAdjacent = useCallback(
    (originalKey: string, newKind: CanvasItemKind, newId: string) => {
      const origin = originalKey.startsWith("folder:")
        ? folderAreaById.current.get(originalKey.slice(7))
        : fileRectByIdRef.current.get(originalKey.slice(5));
      if (!origin) return;
      const occupied: Rect[] = [...folderAreaById.current.values(), ...fileRectByIdRef.current.values()];
      const { x, y } = findFreeSlotNear(origin, occupied);
      const now = new Date().toISOString();
      setCanvasItems((prev) => [
        ...prev.filter((it) => !(it.itemKind === newKind && it.itemId === newId)),
        {
          id: `optimistic:${newKind}:${newId}`,
          projectId,
          itemKind: newKind,
          itemId: newId,
          x,
          y,
          w: FOLDER_ICON_W,
          h: FOLDER_ICON_H,
          z: 0,
          rotation: 0,
          locked: false,
          createdAt: now,
          updatedAt: now,
        },
      ]);
      void pinCanvasItem(projectId, { itemKind: newKind, itemId: newId, x, y, w: FOLDER_ICON_W, h: FOLDER_ICON_H })
        .then((created) => {
          setCanvasItems((prev) => [
            ...prev.filter((it) => it.id !== created.id && !(it.itemKind === newKind && it.itemId === newId)),
            created,
          ]);
        })
        .catch(() => {});
    },
    [projectId],
  );

  const handleDuplicateFolder = useCallback(
    async (folderId: string) => {
      if (!canEdit) return;
      try {
        const copy = await duplicateFolderInPlace(folderId, {
          projectId,
          folders,
          files,
          createFolder: createFolderInStore,
          deleteFolder: deleteFolderInStore,
        });
        pinCopyAdjacent(`folder:${folderId}`, "folder", copy.id);
        await fetchFolders(projectId).catch(() => {});
        onFilesChanged?.();
        toast.success(`Duplicated "${copy.name}"`);
      } catch (err) {
        toast.error(`Couldn't duplicate folder: ${describeProjectFilesError(err)}`);
      }
    },
    [
      projectId,
      folders,
      files,
      createFolderInStore,
      deleteFolderInStore,
      fetchFolders,
      onFilesChanged,
      canEdit,
      pinCopyAdjacent,
    ],
  );

  const handleMoveFolder = useCallback(
    (folderId: string, newParentFolderId: string | null) => reparentFolder(folderId, newParentFolderId),
    [reparentFolder],
  );

  const handleDeleteFolder = useCallback(
    async (folderId: string) => {
      if (!canEdit) return;
      beginLocationMutation();
      // Backend cascades soft-delete to descendant folders + files
      // (migration 056 + folders.ts recursive CTE). The parent workspace
      // reconciles the shared catalog after the mutation.
      try {
        await deleteFolderInStore(projectId, folderId);
        setCanvasItems((prev) => prev.filter((it) => !(it.itemKind === "folder" && it.itemId === folderId)));
        onFilesChanged?.();
      } catch (err) {
        toast.error(`Couldn't delete folder: ${describeProjectFilesError(err)}`);
      } finally {
        endLocationMutation();
      }
    },
    [beginLocationMutation, deleteFolderInStore, endLocationMutation, onFilesChanged, projectId, canEdit],
  );

  const handleCopyFile = useCallback(
    async (file: ProjectFile, targetFolderId: string | null) => {
      if (!canEdit) return;
      try {
        const created = await copyFileToFolder(projectId, file, targetFolderId);
        // Same-folder copy = a Duplicate → seat it beside the original.
        if (targetFolderId === (file.parentFolderId ?? null)) {
          pinCopyAdjacent(`file:${file.id}`, "file", created.id);
        }
        onFilesChanged?.();
        toast.success(`Copied "${file.name}"`);
      } catch (err) {
        toast.error(`Couldn't copy file: ${describeProjectFilesError(err)}`);
      }
    },
    [projectId, canEdit, onFilesChanged, pinCopyAdjacent],
  );

  // Single click on a grid cell — highlight only, no open. Folder + file
  // selection are mutually exclusive so only one tile reads as selected.
  // Visual reading order (top-to-bottom, left-to-right) across folders + files,
  // used for shift-range selection.
  const orderedTileKeys = useMemo(() => {
    const items: { key: string; x: number; y: number }[] = [
      ...effectiveFolderAreas
        .filter((folderArea) => !folderArea.virtualPath)
        .map((folderArea) => ({ key: `folder:${folderArea.id}`, x: folderArea.x, y: folderArea.y })),
      ...effectiveFilePlacements.map((p) => ({ key: `file:${p.fileId}`, x: p.x, y: p.y })),
    ];
    items.sort((m, n) => m.y - n.y || m.x - n.x);
    return items.map((i) => i.key);
  }, [effectiveFolderAreas, effectiveFilePlacements]);

  const selectedFileIds = useMemo(() => {
    const s = new Set<string>();
    for (const key of selection.selected) if (key.startsWith("file:")) s.add(key.slice(5));
    return s;
  }, [selection.selected]);

  const realFolderIds = useMemo(() => new Set(folders.map((folder) => folder.id)), [folders]);

  const selectedFolderIds = useMemo(() => {
    const s = new Set<string>();
    for (const key of selection.selected) {
      if (!key.startsWith("folder:")) continue;
      const folderId = key.slice(7);
      if (realFolderIds.has(folderId)) s.add(folderId);
    }
    return s;
  }, [realFolderIds, selection.selected]);

  // Files rendered with the selected ring = multi-selection ∪ the open-preview
  // file ∪ the externally-highlighted file.
  const displaySelectedFileIds = useMemo(() => {
    const s = new Set(selectedFileIds);
    if (openFile?.id) s.add(openFile.id);
    if (highlightedFileId) s.add(highlightedFileId);
    return s;
  }, [selectedFileIds, openFile?.id, highlightedFileId]);

  // Cmd+V target: a single selected folder receives the paste; otherwise the
  // current level.
  const pasteTargetFolderId = useMemo(() => {
    const keys = [...selection.selected];
    if (keys.length === 1 && keys[0]?.startsWith("folder:")) {
      const folderId = keys[0].slice(7);
      if (realFolderIds.has(folderId)) return folderId;
    }
    return currentFolderId;
  }, [selection.selected, currentFolderId, realFolderIds]);

  const handleSelectGridFile = useCallback(
    (file: ProjectFile, e: React.MouseEvent) => {
      selection.selectOnClick(
        `file:${file.id}`,
        { metaKey: e.metaKey, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey },
        orderedTileKeys,
      );
    },
    [selection, orderedTileKeys],
  );

  const handleSelectFolder = useCallback(
    (folderId: string, e: React.MouseEvent) => {
      selection.selectOnClick(
        `folder:${folderId}`,
        { metaKey: e.metaKey, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey },
        orderedTileKeys,
      );
    },
    [selection, orderedTileKeys],
  );

  // Double click / Enter on a grid cell — open the preview modal (Quick Look)
  // for ALL files. The modal's own "Full preview" button routes generated
  // artifacts to their fullscreen view, so there's no generated-vs-other branch
  // here anymore. Virtual Figma frame tiles ignore tile-body opens — pin is
  // driven by the explicit checkbox overlay inside FigmaFrameTile so a casual
  // tap never mutates the chat row.
  const handleOpenGridFile = useCallback(
    (file: ProjectFile) => {
      const meta = readFigmaFrameVirtualMeta(file);
      if (meta) return;
      setOpenFile(file);
      onSelectedFileChange?.(file);
    },
    [onSelectedFileChange],
  );

  const handleRenameCanvasFile = useCallback(
    async (file: ProjectFile, nextName: string) => {
      if (!canEdit) return;
      const trimmed = nextName.trim();
      if (!trimmed || trimmed === file.name) return;
      setFiles((prev) => prev.map((item) => (item.id === file.id ? { ...item, name: trimmed } : item)));
      setOpenFile((current) => (current?.id === file.id ? { ...current, name: trimmed } : current));
      try {
        const updated = await updateFile(file.id, { name: trimmed });
        clearProjectPathCache(updated.projectId);
        setFiles((prev) => prev.map((item) => (item.id === file.id ? updated : item)));
        setOpenFile((current) => (current?.id === file.id ? updated : current));
        onFilesChanged?.();
        toast.success(`Renamed "${updated.name}"`);
      } catch (err) {
        setFiles((prev) => prev.map((item) => (item.id === file.id ? file : item)));
        setOpenFile((current) => (current?.id === file.id ? file : current));
        toast.error(`Couldn't rename file: ${describeProjectFilesError(err)}`);
      }
    },
    [canEdit, onFilesChanged],
  );

  const handleRequestDeleteFile = useCallback(
    (file: ProjectFile) => {
      if (!canEdit) return;
      setFilePendingDelete(file);
    },
    [canEdit],
  );

  const archiveDownload = useProjectFilesArchiveDownload(projectId);

  // One bulk-action set spanning the WHOLE selection (files AND folders), shared
  // by the file menu and the folder menu so delete/duplicate/move operate on
  // every selected tile — not just the one whose `…` menu was opened (§27 fix).
  const bulkSelection = useMemo(() => {
    const totalCount = selectedFileIds.size + selectedFolderIds.size;
    if (totalCount <= 1) return null;
    const fileList = files.filter((f) => selectedFileIds.has(f.id));
    const folderIdList = [...selectedFolderIds];
    return {
      count: totalCount,
      onDeleteAll: () => setPendingDelete({ kind: "bulk", files: fileList, folderIds: folderIdList }),
      onDownloadAll: () =>
        archiveDownload.downloadSelection({ fileIds: fileList.map((f) => f.id), folderIds: folderIdList }),
      ...(fileList.every((file) => parseGeneratedFilePath(file.name) === null)
        ? {
            onDuplicateAll: () => {
              for (const f of fileList) void handleCopyFile(f, f.parentFolderId ?? null);
              for (const id of folderIdList) void handleDuplicateFolder(id);
            },
          }
        : {}),
      onMoveAll: (target: string | null) => {
        for (const f of fileList) void reparentFile(f.id, target);
        for (const id of folderIdList) void handleMoveFolder(id, target);
      },
    };
  }, [
    selectedFileIds,
    selectedFolderIds,
    files,
    archiveDownload.downloadSelection,
    handleCopyFile,
    handleDuplicateFolder,
    reparentFile,
    handleMoveFolder,
  ]);

  // ── Clean Up (§27) ────────────────────────────────────────────────
  //
  // Snap the CURRENT LEVEL's folders + files to a grid. Folders and files now
  // share the same uniform icon-cell footprint, so the sorted layout is a clean
  // uniform grid. Upsert canvas_items for every item: PATCH when a pin exists,
  // POST when it doesn't. `busy` guards re-sorts mid-request.
  const [autoSortBusy, setAutoSortBusy] = useState(false);
  const sortableItems = useMemo<SortableItem[]>(() => {
    const out: SortableItem[] = [];
    for (const f of generatedPathProjection.realFolders) {
      out.push({ id: f.id, kind: "folder", createdAt: f.createdAt, w: FOLDER_ICON_W, h: FOLDER_ICON_H });
    }
    for (const f of levelDisplayFiles) {
      const size = getCanvasFileSize(f);
      out.push({ id: f.id, kind: "file", createdAt: f.createdAt, w: size.w, h: size.h });
    }
    return out;
  }, [generatedPathProjection.realFolders, levelDisplayFiles]);

  const handleAutoSort = useCallback(async () => {
    if (!canWriteToLocation || autoSortBusy || sortableItems.length === 0) return;
    setAutoSortBusy(true);
    const placements = computeAutoSortedLayout(sortableItems, {
      slotWidth: CELL_W,
      slotHeight: CELL_H,
      maxRowWidth: Math.max(CELL_W, containerWidth - GRID_EDGE_PADDING * 2),
    });
    const keyOf = (kind: CanvasItemKind, itemId: string) => `${kind}:${itemId}`;

    // 1) Optimistic snap — apply the sorted positions LOCALLY first so Clean Up
    //    is visible immediately on every level. The canvas_items endpoint is
    //    root-only and 400s when pinning items inside a folder (§27 review), so
    //    the optimistic layout is what makes sub-folder Clean Up actually work.
    setCanvasItems((prev) => {
      const byKey = new Map(prev.map((it) => [keyOf(it.itemKind, it.itemId), it]));
      for (const p of placements) {
        const k = keyOf(p.kind, p.id);
        const existing = byKey.get(k);
        if (existing) {
          byKey.set(k, { ...existing, x: p.x, y: p.y, w: p.w, h: p.h });
        } else {
          byKey.set(k, {
            id: `optimistic:${k}`,
            projectId,
            itemKind: p.kind,
            itemId: p.id,
            x: p.x,
            y: p.y,
            w: p.w,
            h: p.h,
            z: 0,
            rotation: 0,
            locked: false,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          });
        }
      }
      return [...byKey.values()];
    });

    // 2) Persist best-effort. Items the server rejects (e.g. folder children)
    //    keep their optimistic position for the session instead of snapping back.
    const pinnedByKey = new Map(
      canvasItems.filter((it) => !it.id.startsWith("optimistic:")).map((it) => [keyOf(it.itemKind, it.itemId), it]),
    );
    try {
      const results = await Promise.all(
        placements.map(async (p) => {
          const existing = pinnedByKey.get(keyOf(p.kind, p.id));
          try {
            if (existing) return await patchCanvasItem(existing.id, { x: p.x, y: p.y, w: p.w, h: p.h });
            return await pinCanvasItem(projectId, { itemKind: p.kind, itemId: p.id, x: p.x, y: p.y, w: p.w, h: p.h });
          } catch {
            return null;
          }
        }),
      );
      const nextByKey = new Map<string, CanvasItem>();
      for (const item of results) {
        if (item) nextByKey.set(keyOf(item.itemKind, item.itemId), item);
      }
      if (nextByKey.size > 0) {
        setCanvasItems((prev) => prev.map((it) => nextByKey.get(keyOf(it.itemKind, it.itemId)) ?? it));
      }
      toast.success(`Sorted ${placements.length} item${placements.length === 1 ? "" : "s"}`);
    } finally {
      setAutoSortBusy(false);
    }
  }, [canWriteToLocation, autoSortBusy, sortableItems, canvasItems, projectId, containerWidth]);

  const uploadFilesTo = useCallback(
    async (dropped: File[], folderId: string | null) => {
      if (!canEdit || dropped.length === 0) return;
      if (onUploadFiles) {
        await onUploadFiles(dropped, folderId);
      } else {
        for (const file of dropped) {
          try {
            await uploadFileToProject(projectId, file, { parentFolderId: folderId });
            toast.success(`Uploaded "${file.name}"`);
          } catch (err) {
            toast.error(`Upload failed for ${file.name}: ${describeProjectFilesError(err)}`);
          }
        }
      }
      if (!onUploadFiles) onFilesChanged?.();
    },
    [projectId, onFilesChanged, onUploadFiles, canEdit],
  );

  const handleEmptyCanvasDrop = useCallback(
    (dropped: File[]) => {
      if (canWriteToLocation) void uploadFilesTo(dropped, currentFolderId);
    },
    [canWriteToLocation, uploadFilesTo, currentFolderId],
  );

  // Desktop drag-and-drop onto the populated grid → upload into the current
  // folder level. (Empty projects use EmptyProjectCanvas's own dropzone.)
  const handleGridFilesDrop = useCallback(
    (e: React.DragEvent) => {
      setIsFileDragActive(false);
      if (!canWriteToLocation) return;
      const dropped = Array.from(e.dataTransfer?.files ?? []);
      if (dropped.length === 0) return;
      e.preventDefault();
      void uploadFilesTo(dropped, currentFolderId);
    },
    [canWriteToLocation, uploadFilesTo, currentFolderId],
  );

  // Paste the buffered selection (Cmd+C → Cmd+V) into a folder. Files are
  // copied via client-side download+reupload; folders are DEEP-copied — the
  // folder, its files, and its subfolders are recreated under the target (the
  // backend duplicate is shell-only, so we recurse client-side). Skips
  // non-downloadable rows (links) and self/descendant folder targets.
  const pasteClipboardInto = useCallback(
    async (keys: string[], targetFolderId: string | null) => {
      if (!canWriteToLocation || keys.length === 0) return;
      const foldersSnapshot = folders;
      const filesSnapshot = files;
      const copyCtx = {
        projectId,
        folders: foldersSnapshot,
        files: filesSnapshot,
        createFolder: createFolderInStore,
        deleteFolder: deleteFolderInStore,
      };

      let pasted = 0;
      for (const key of keys) {
        if (key.startsWith("file:")) {
          const file = filesSnapshot.find((f) => f.id === key.slice(5));
          if (!file || !file.storagePath) continue;
          try {
            await copyFileToFolder(projectId, file, targetFolderId);
            pasted += 1;
          } catch {
            // Per-item failure is non-fatal — keep going.
          }
        } else if (key.startsWith("folder:")) {
          const id = key.slice(7);
          // Block pasting a folder into itself or one of its descendants.
          if (id === targetFolderId || (targetFolderId && isFolderInSubtree(foldersSnapshot, targetFolderId, id))) {
            continue;
          }
          try {
            await copyFolderTree(id, targetFolderId, copyCtx);
            pasted += 1;
          } catch {
            // ignore — report the rest
          }
        }
      }

      await fetchFolders(projectId).catch(() => {});
      onFilesChanged?.();
      if (pasted > 0) toast.success(`Pasted ${pasted} item${pasted === 1 ? "" : "s"}`);
    },
    [
      canWriteToLocation,
      folders,
      files,
      projectId,
      createFolderInStore,
      deleteFolderInStore,
      fetchFolders,
      onFilesChanged,
    ],
  );

  // Cmd/Ctrl+C — stash the selected files for a later paste.
  useEffect(() => {
    if (!canEdit) return;
    const onCopy = (e: ClipboardEvent) => {
      const container = canvasContainerRef.current;
      if (!container || container.offsetParent === null) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) {
        return;
      }
      const keys = [...selection.selected];
      if (keys.length === 0) return;
      e.preventDefault();
      copyBufferRef.current = keys;
      toast.success(`Copied ${keys.length} item${keys.length === 1 ? "" : "s"}`);
    };
    document.addEventListener("copy", onCopy);
    return () => document.removeEventListener("copy", onCopy);
  }, [canEdit, selection.selected]);

  // Cmd/Ctrl+V — paste OS-clipboard image files, OR the files stashed by Cmd+C,
  // into the selected folder (else the current level). Guarded so it only fires
  // while the grid is visible (offsetParent is null under a `hidden` ancestor)
  // and not while typing in an input.
  useEffect(() => {
    if (!canWriteToLocation) return;
    const onPaste = (e: ClipboardEvent) => {
      const container = canvasContainerRef.current;
      if (!container || container.offsetParent === null) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) {
        return;
      }
      if (copyBufferRef.current.length > 0) {
        e.preventDefault();
        void pasteClipboardInto(copyBufferRef.current, pasteTargetFolderId);
        return;
      }
      const pasted = Array.from(e.clipboardData?.files ?? []);
      if (pasted.length > 0) {
        e.preventDefault();
        void uploadFilesTo(pasted, pasteTargetFolderId);
      }
    };
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, [canWriteToLocation, uploadFilesTo, pasteClipboardInto, pasteTargetFolderId]);

  // Marquee (rubber-band) selection: pointerdown on the empty surface starts a
  // rectangle; tiles whose rects intersect it become selected. A plain click on
  // empty space (no drag) clears the selection. Holding Cmd/Shift extends the
  // existing selection. Reads the live tile rects from the synced layout refs.
  const handleSurfacePointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (e.button !== 0) return;
      const start = screenPointToCanvasPoint(e, canvasContainerRef.current);
      if (!start) return;
      const additive = e.metaKey || e.ctrlKey || e.shiftKey;
      const base = new Set(selection.selected);
      marqueeRef.current = { startX: start.x, startY: start.y, moved: false, additive };

      const onMove = (ev: PointerEvent) => {
        const st = marqueeRef.current;
        if (!st) return;
        const cur = screenPointToCanvasPoint(ev, canvasContainerRef.current);
        if (!cur) return;
        const rect = {
          x: Math.min(st.startX, cur.x),
          y: Math.min(st.startY, cur.y),
          w: Math.abs(cur.x - st.startX),
          h: Math.abs(cur.y - st.startY),
        };
        if (!st.moved && (rect.w > 4 || rect.h > 4)) st.moved = true;
        setMarquee(rect);
        const keys = new Set<string>(st.additive ? base : []);
        for (const [id, r] of folderAreaById.current) if (rectsOverlap(rect, r)) keys.add(`folder:${id}`);
        for (const [id, r] of fileRectByIdRef.current) if (rectsOverlap(rect, r)) keys.add(`file:${id}`);
        selection.setSelection(keys);
      };
      const detach = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        marqueeTeardownRef.current = null;
      };
      const onUp = () => {
        detach();
        const st = marqueeRef.current;
        marqueeRef.current = null;
        setMarquee(null);
        // A plain click on empty space (no drag, no modifier) clears selection.
        if (st && !st.moved && !st.additive) selection.clear();
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      // Remember how to detach so an unmount mid-drag doesn't leak the window
      // listeners (the pointerup that would clean them up never arrives).
      marqueeTeardownRef.current = detach;
    },
    [selection],
  );

  useEffect(() => () => marqueeTeardownRef.current?.(), []);

  // Finder-style toolbar actions, scoped to the current folder level. The new
  // folder is pinned near the top-left of the current scroll viewport so it's
  // visibly in view, then dropped straight into inline-rename mode with its
  // name pre-selected (macOS pattern).
  const handleCreateFolderHere = useCallback(async () => {
    if (!canWriteToLocation) return;
    try {
      const folder = await createFolderInStore(projectId, {
        name: nextFolderName(folders.filter((f) => (f.parentFolderId ?? null) === currentFolderId).map((f) => f.name)),
        parentFolderId: currentFolderId,
      });
      // Place the new folder in the first free grid cell so it never lands on
      // top of an existing folder/file. Occupied rects come from the synced
      // layout refs (manual or arranged positions).
      const occupied: Rect[] = [...folderAreaById.current.values(), ...fileRectByIdRef.current.values()];
      const columns = Math.max(
        1,
        Math.floor(
          ((containerWidth || FOLDER_GRID_COLUMNS * (FOLDER_ICON_W + FOLDER_GRID_GUTTER)) -
            GRID_EDGE_PADDING * 2 +
            FOLDER_GRID_GUTTER) /
            (FOLDER_ICON_W + FOLDER_GRID_GUTTER),
        ),
      );
      const { x, y } = findFreeGridSlot(occupied, columns);
      // Optimistically place the pinned tile so it renders in view this frame,
      // then persist the pin (same pattern the drag-commit create uses).
      setCanvasItems((prev) => [
        ...prev.filter((it) => !(it.itemKind === "folder" && it.itemId === folder.id)),
        {
          id: `optimistic:folder:${folder.id}`,
          projectId,
          itemKind: "folder",
          itemId: folder.id,
          x,
          y,
          w: FOLDER_ICON_W,
          h: FOLDER_ICON_H,
          z: 0,
          rotation: 0,
          locked: false,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ]);
      void pinCanvasItem(projectId, {
        itemKind: "folder",
        itemId: folder.id,
        x,
        y,
        w: FOLDER_ICON_W,
        h: FOLDER_ICON_H,
      })
        .then((created) => {
          setCanvasItems((prev) => [
            ...prev.filter((it) => it.id !== created.id && !(it.itemKind === "folder" && it.itemId === folder.id)),
            created,
          ]);
        })
        .catch(() => {
          // Pin failed: leave the optimistic tile so the folder stays in view;
          // it'll fall back to auto-grid placement after the next refresh.
        });
      setPendingRenameFolderId(folder.id);
    } catch (err) {
      toast.error(`Couldn't create folder: ${describeProjectFilesError(err)}`);
    }
  }, [projectId, folders, createFolderInStore, currentFolderId, canWriteToLocation, containerWidth]);

  const addFileInputRef = useRef<HTMLInputElement>(null);
  const handleAddFilesSelected = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const selected = e.target.files ? Array.from(e.target.files) : [];
      e.target.value = "";
      if (!canWriteToLocation || selected.length === 0) return;
      await uploadFilesTo(selected, currentFolderId);
    },
    [currentFolderId, canWriteToLocation, uploadFilesTo],
  );

  // Expose the Finder chrome actions to the FilesWorkspace toolbar via the
  // nav store. Only register the handlers the current role/level supports so
  // the toolbar can disable/hide buttons that have no action. Clear on unmount.
  const canCleanUp = canWriteToLocation && !autoSortBusy && sortableItems.length > 0;
  useEffect(() => {
    registerActions({
      ...(canWriteToLocation ? { createFolder: () => void handleCreateFolderHere() } : {}),
      ...(canWriteToLocation ? { addFiles: () => addFileInputRef.current?.click() } : {}),
      ...(canCleanUp ? { cleanUp: () => void handleAutoSort() } : {}),
    });
    return () => registerActions({});
  }, [registerActions, canWriteToLocation, canCleanUp, handleCreateFolderHere, handleAutoSort]);

  // Size the (non-transformed) surface to contain every tile + folder icon so
  // the scrollable container can produce scrollbars. Min 100% via CSS keeps it
  // filling the viewport when content is small.
  const surfaceSize = useMemo(() => {
    let maxRight = 0;
    let maxBottom = 0;
    for (const p of effectiveFilePlacements) {
      maxRight = Math.max(maxRight, p.x + p.w);
      maxBottom = Math.max(maxBottom, p.y + p.h);
    }
    for (const a of effectiveFolderAreas) {
      maxRight = Math.max(maxRight, a.x + a.w);
      maxBottom = Math.max(maxBottom, a.y + a.h);
    }
    // Arranged grids already wrap to the visible width, so don't add the wide
    // horizontal scroll gutter — it would spawn a needless horizontal scrollbar.
    // minWidth:100% still fills the surface; manual layout keeps the gutter so
    // tiles can be dragged past the right edge.
    const horizontalPadding = isArranged ? GRID_EDGE_PADDING : SURFACE_PADDING;
    return { width: maxRight + horizontalPadding, height: maxBottom + SURFACE_PADDING };
  }, [effectiveFilePlacements, effectiveFolderAreas, isArranged]);

  // Wait for files + folders to hydrate before deciding this is an
  // empty project — an unresolved fetch renders as a loading overlay,
  // not the empty-state CTA with destructive onClick handlers.
  const isEmptyProject = canvasReadiness.showEmpty;

  return (
    <>
      <FileDeleteDialog
        file={filePendingDelete}
        busy={deleteFileBusy}
        onClose={() => {
          if (!deleteFileBusy) setFilePendingDelete(null);
        }}
        onConfirm={() => void handleConfirmDeleteFile()}
      />
      <ConfirmDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null);
        }}
        title={
          pendingDelete?.kind === "bulk"
            ? `Delete ${pendingDelete.files.length + pendingDelete.folderIds.length} item${pendingDelete.files.length + pendingDelete.folderIds.length === 1 ? "" : "s"}?`
            : `Delete "${pendingDelete?.kind === "folder" ? pendingDelete.name : ""}"?`
        }
        description={
          pendingDelete?.kind === "folder" || (pendingDelete?.kind === "bulk" && pendingDelete.folderIds.length > 0)
            ? "Deleting a folder also removes the files inside it."
            : undefined
        }
        confirmLabel="Delete"
        destructive
        onConfirm={() => {
          const target = pendingDelete;
          setPendingDelete(null);
          if (target?.kind === "folder") void handleDeleteFolder(target.id);
          else if (target?.kind === "bulk") void handleDeleteSelection(target.files, target.folderIds);
        }}
      />
      <GetInfoDialog target={infoTarget} folders={folders} onClose={() => setInfoTarget(null)} />
      <div
        className="absolute inset-0"
        onDragEnter={(e) => {
          if (!canWriteToLocation || isEmptyProject || !e.dataTransfer.types.includes("Files")) return;
          e.preventDefault();
          setIsFileDragActive(true);
        }}
        onDragOver={(e) => {
          if (!canWriteToLocation || isEmptyProject || !e.dataTransfer.types.includes("Files")) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
          setIsFileDragActive(true);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setIsFileDragActive(false);
        }}
        onDrop={(e) => {
          if (isEmptyProject) return;
          handleGridFilesDrop(e);
        }}
      >
        {isFileDragActive && !isEmptyProject && (
          <div className="pointer-events-none absolute inset-2 z-50 flex items-center justify-center rounded-xl border-2 border-dashed border-foreground/30 bg-background/70">
            <p className="text-sm font-medium text-foreground">Drop to upload to this folder</p>
          </div>
        )}
        {/* No pan/zoom — a fixed-scale, normally-scrolling Finder folder. */}
        <CanvasShell
          containerRef={canvasContainerRef}
          onPointerDown={() => {}}
          onPointerMove={() => {}}
          onPointerUp={() => {}}
          showGrid={false}
          scrollable
        >
          <div
            ref={canvasSurfaceRef}
            data-testid="project-canvas-surface"
            // select-none so dragging the marquee never triggers native text
            // selection on tile labels (which painted a stray blue ::selection
            // highlight over files the user hadn't selected — §27 review).
            className="relative select-none"
            onPointerDown={canvasReadiness.canWrite ? handleSurfacePointerDown : undefined}
            style={{
              minWidth: "100%",
              minHeight: "100%",
              width: surfaceSize.width,
              height: surfaceSize.height,
            }}
          >
            {marquee && (
              <div
                className="pointer-events-none absolute z-40 rounded-sm border border-sky-500/40 bg-sky-500/10"
                style={{ left: marquee.x, top: marquee.y, width: marquee.w, height: marquee.h }}
              />
            )}
            {canvasReadiness.showContent && !isEmptyProject && (
              <>
                <FileLayer
                  files={levelDisplayFiles}
                  assetFiles={displayFiles}
                  placements={effectiveFilePlacements}
                  displayNames={displayNames}
                  selectedFileIds={displaySelectedFileIds}
                  onSelectFile={handleSelectGridFile}
                  onOpenFile={handleOpenGridFile}
                  onBeginDrag={onBeginFileDrag}
                  canDragFile={(file) => parseGeneratedFilePath(file.name) === null}
                  getDragOffset={getFileDragOffset}
                  dragScale={dragScale}
                  projectFolders={folders}
                  onRenameFile={handleRenameCanvasFile}
                  canRenameFile={(file) => parseGeneratedFilePath(file.name) === null}
                  onMoveFile={(file, nextParentFolderId) => void reparentFile(file.id, nextParentFolderId)}
                  onCopyFile={(file, targetFolderId) => void handleCopyFile(file, targetFolderId)}
                  canDuplicateFile={(file) => parseGeneratedFilePath(file.name) === null}
                  onDeleteFile={handleRequestDeleteFile}
                  bulkSelection={bulkSelection}
                  onGetInfo={(file) => setInfoTarget({ kind: "file", file })}
                  canEdit={canvasReadiness.canWrite}
                  scrollRootRef={canvasContainerRef}
                />
                <FolderIconLayer
                  folders={effectiveFolderAreas}
                  dropTargetFolderId={dropTargetFolderId}
                  autoRenameFolderId={pendingRenameFolderId}
                  onAutoRenameConsumed={() => setPendingRenameFolderId(null)}
                  onBeginDrag={onBeginFolderDrag}
                  getDragOffset={getFolderDragOffset}
                  dragScale={dragScale}
                  selectedFolderIds={selectedFolderIds}
                  onSelectFolder={handleSelectFolder}
                  onOpenFolder={handleOpenFolder}
                  projectFolders={folders}
                  onRenameFolder={handleRenameFolder}
                  onDuplicateFolder={handleDuplicateFolder}
                  onMoveFolder={handleMoveFolder}
                  onDeleteFolder={(folderId) => {
                    const folder = folders.find((f) => f.id === folderId);
                    setPendingDelete({ kind: "folder", id: folderId, name: folder?.name ?? "this folder" });
                  }}
                  bulkSelection={bulkSelection}
                  onGetInfo={(folderId) => {
                    const folder = folders.find((f) => f.id === folderId);
                    if (folder) {
                      setInfoTarget({ kind: "folder", folder, itemCount: childCountByFolderId.get(folderId) ?? 0 });
                    }
                  }}
                  canEdit={canvasReadiness.canWrite}
                />
                {noItemsMatch && fileCatalog.ready && (
                  <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                    <p className="text-sm text-muted-foreground">No items match</p>
                  </div>
                )}
              </>
            )}
          </div>
        </CanvasShell>
        {/* Failure only, matching the list view. This overlay displaces nothing,
         *  but a caption that appears and disappears inside a second still reads
         *  as a glitch rather than as progress — the tiles arriving say the same
         *  thing without the flicker. */}
        {fileCatalog.error && (
          <div
            role="alert"
            className="absolute left-1/2 top-3 z-40 flex -translate-x-1/2 items-center gap-3 rounded-sm border border-border bg-background/95 px-3 py-2 text-sm text-muted-foreground shadow-soft"
          >
            <span>Couldn't load all project contents. Showing the project contents that did load.</span>
            <button type="button" className="font-medium text-foreground underline" onClick={fileCatalog.onRetry}>
              Retry
            </button>
          </div>
        )}
        {isEmptyProject && (
          <EmptyProjectCanvas
            title="Drop your first file"
            subtitle="Drop files here to add them to this project."
            onFiles={handleEmptyCanvasDrop}
            {...(onCreateChat ? { onCreateChat } : {})}
          />
        )}
        {/* Hidden upload input — driven by the toolbar "Add file" action via the
            files-nav store; kept mounted here so the ref survives. */}
        {canvasReadiness.canWrite && (
          <input ref={addFileInputRef} type="file" multiple className="hidden" onChange={handleAddFilesSelected} />
        )}
      </div>
      <ProjectFilePreviewModal
        file={openFile}
        files={files}
        generation={null}
        canEdit={canvasReadiness.canWrite}
        onClose={() => {
          setOpenFile(null);
          onSelectedFileChange?.(null);
        }}
        onOpenTask={(taskId) => onOpenTask?.(taskId)}
        {...(onOpenFullPreview ? { onOpenFullPreview } : {})}
        {...(onOpenTimeline && isCanonicalVideoComposition(openFile, folders) ? { onOpenTimeline } : {})}
        {...(onEditWithAINavigate ? { onEditWithAINavigate } : {})}
        onDelete={handleRequestDeleteFile}
      />
    </>
  );
}
