import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ProjectFile } from "@/api/files";
import type { ProjectFolder } from "@/api/folders";
import { ProjectFileMenu, type ProjectFileMenuMultiSelection } from "@/components/project/ProjectFileMenu";
import { ProjectFileThumbnail } from "@/components/project/ProjectFileThumbnail";
import { cn } from "@/components/ui/cn";
import { CELL_H, CELL_W, TILE_MENU_SLOT, TILE_MENU_TRIGGER, type TilePlacement } from "@/lib/canvas-layout";
import { type FileViewport, selectViewportPlacements } from "@/lib/file-viewport";

const FILE_TILE_OVERSCAN_PX = 480;

/**
 * Finder-style icon view — each file renders as a uniform icon cell (a fixed
 * thumbnail/type-icon box on top + a 2-line filename label below) sharing the
 * same footprint as folder icons (`FolderIconLayer`). Placements come from
 * `composePlacements(files, canvasItems)` so the layer doesn't have to know
 * about the pinned/auto distinction.
 *
 * Drag is owned by ProjectCanvas via `useCanvasDrag`: this layer just reports
 * `pointerdown` to `onBeginDrag` and reads the optional `getDragOffset` for the
 * optimistic visual translation. Single click selects (highlight only),
 * double-click / Enter opens.
 */

export interface FileLayerProps {
  /** Files placed at the level currently on screen. */
  files: ProjectFile[];
  /** The WHOLE project.s files, for HTML thumbnails resolving their asset refs
   *  (a page.s ref can point outside the level it is placed in). Required, not
   *  optional: an omitted list renders an error card, not a degraded tile (#2040). */
  assetFiles: readonly ProjectFile[];
  placements: TilePlacement[];
  /** Per-file display labels. The underlying ProjectFile name remains unchanged
   *  for preview, download, move, and delete callbacks. */
  displayNames?: ReadonlyMap<string, string>;
  /** File ids rendered with the selected ring (multi-selection). */
  selectedFileIds?: ReadonlySet<string>;
  /** Single click — select (event carries Cmd/Shift modifiers). */
  onSelectFile?: (file: ProjectFile, e: React.MouseEvent) => void;
  /** Double click / Enter — open (full preview for generated artifacts, else inspector). */
  onOpenFile?: (file: ProjectFile) => void;
  /** Initiates a drag for this file. ProjectCanvas hands in `useCanvasDrag.beginDrag`. */
  onBeginDrag?: (fileId: string, e: React.PointerEvent) => void;
  canDragFile?: (file: ProjectFile) => boolean;
  /** Returns `{dx, dy}` for the tile if it's currently being dragged. */
  getDragOffset?: (fileId: string) => { dx: number; dy: number } | null;
  /** Converts screen-space pointer deltas to canvas-space transforms while zoomed. */
  dragScale?: number;
  projectFolders?: ProjectFolder[];
  onRenameFile?: (file: ProjectFile, newName: string) => void;
  canRenameFile?: (file: ProjectFile) => boolean;
  onMoveFile?: (file: ProjectFile, newParentFolderId: string | null) => void;
  onCopyFile?: (file: ProjectFile, targetFolderId: string | null) => void;
  canDuplicateFile?: (file: ProjectFile) => boolean;
  onDeleteFile?: (file: ProjectFile) => void;
  /** Unified bulk actions over the WHOLE selection (files + folders). Non-null
   *  only when 2+ tiles are selected; shown in any selected file's `…` menu. */
  bulkSelection?: ProjectFileMenuMultiSelection | null;
  onGetInfo?: (file: ProjectFile) => void;
  canEdit?: boolean;
  className?: string;
  /** Scroll container that defines which tile cells should be mounted. */
  scrollRootRef?: RefObject<HTMLDivElement | null>;
}

export function FileLayer({
  files,
  assetFiles,
  placements,
  displayNames,
  selectedFileIds,
  onSelectFile,
  onOpenFile,
  onBeginDrag,
  canDragFile,
  getDragOffset,
  dragScale = 1,
  projectFolders = [],
  onRenameFile,
  canRenameFile,
  onMoveFile,
  onCopyFile,
  canDuplicateFile,
  onDeleteFile,
  bulkSelection,
  onGetInfo,
  canEdit = true,
  className,
  scrollRootRef,
}: FileLayerProps) {
  const byId = useMemo(() => new Map(files.map((file) => [file.id, file])), [files]);
  const menuWired = Boolean(onRenameFile && onMoveFile && onDeleteFile);
  // Inline rename mode is cell-local — at most one file editing at a time.
  const [renamingId, setRenamingId] = useState<string | null>(null);
  // The hovered tile raises above its neighbours so an overlapping tile (and
  // its `…` menu) stays reachable. Inline z-index because the drag transform
  // already lives on the same element.
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [viewport, setViewport] = useState<FileViewport | null>(null);
  const frameRef = useRef<number | null>(null);

  useEffect(() => {
    const root = scrollRootRef?.current;
    if (!root) return;

    const measure = () => {
      frameRef.current = null;
      const next = {
        x: root.scrollLeft,
        y: root.scrollTop,
        width: root.clientWidth,
        height: root.clientHeight,
      };
      setViewport((current) =>
        current &&
        current.x === next.x &&
        current.y === next.y &&
        current.width === next.width &&
        current.height === next.height
          ? current
          : next,
      );
    };
    const scheduleMeasure = () => {
      if (frameRef.current !== null) return;
      frameRef.current = window.requestAnimationFrame(measure);
    };

    measure();
    root.addEventListener("scroll", scheduleMeasure, { passive: true });
    const resizeObserver = new ResizeObserver(scheduleMeasure);
    resizeObserver.observe(root);
    return () => {
      root.removeEventListener("scroll", scheduleMeasure);
      resizeObserver.disconnect();
      if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    };
  }, [scrollRootRef]);

  const forcedFileIds = useMemo(() => {
    const ids = new Set<string>();
    if (renamingId) ids.add(renamingId);
    for (const placement of placements) {
      if (getDragOffset?.(placement.fileId)) ids.add(placement.fileId);
    }
    return ids;
  }, [getDragOffset, placements, renamingId]);
  const visiblePlacements = useMemo(
    () =>
      selectViewportPlacements(placements, viewport, {
        overscan: FILE_TILE_OVERSCAN_PX,
        forcedFileIds,
      }),
    [forcedFileIds, placements, viewport],
  );

  return (
    <div
      className={cn("pointer-events-none absolute inset-0", className)}
      data-mounted-file-count={visiblePlacements.length}
      data-total-file-count={placements.length}
    >
      {visiblePlacements.map((placement) => {
        const file = byId.get(placement.fileId);
        if (!file) return null;
        const selected = selectedFileIds?.has(file.id) ?? false;
        const offset = getDragOffset?.(file.id) ?? null;
        const isRenaming = renamingId === file.id;
        const displayName = displayNames?.get(file.id) ?? file.name;
        const dragEnabled = canDragFile?.(file) ?? true;
        const renameEnabled = canRenameFile?.(file) ?? true;
        const duplicateEnabled = canDuplicateFile?.(file) ?? true;
        return (
          <div
            key={file.id}
            data-file-tile={file.id}
            role="button"
            tabIndex={0}
            aria-label={`Open file ${file.name}`}
            onPointerEnter={() => setHoveredId(file.id)}
            onPointerLeave={() => setHoveredId((cur) => (cur === file.id ? null : cur))}
            onPointerDown={(e) => {
              if (isRenaming) return;
              e.stopPropagation();
              if (dragEnabled) onBeginDrag?.(file.id, e);
            }}
            onClick={(e) => {
              if (isRenaming) return;
              onSelectFile?.(file, e);
            }}
            onDoubleClick={(e) => {
              e.stopPropagation();
              onOpenFile?.(file);
            }}
            onKeyDown={(e) => {
              if (isRenaming) return;
              if (e.key !== "Enter") return;
              e.preventDefault();
              onOpenFile?.(file);
            }}
            style={{
              position: "absolute",
              left: placement.x,
              top: placement.y,
              // Uniform Finder cell — ignore any legacy per-file w/h stored in
              // canvas_items (old canvas era) so every tile is the same size.
              width: CELL_W,
              height: CELL_H,
              // Drag offset applied via GPU-composited transform so
              // pointer-move does not trigger layout (AGENTS.md § Non-negotiable implementation rules root
              // cause fix for choppy drag).
              transform: offset ? `translate3d(${offset.dx * dragScale}px, ${offset.dy * dragScale}px, 0)` : undefined,
              willChange: offset ? "transform" : undefined,
              zIndex: offset ? 1000 : hoveredId === file.id ? 30 : placement.z + (selected ? 1 : 0),
              touchAction: "none",
            }}
            className={cn(
              "group pointer-events-auto flex cursor-grab flex-col items-center",
              offset && "cursor-grabbing",
            )}
          >
            {/* Highlight hugs the icon+label so a 1-line name doesn't leave a tall
                empty selection block (macOS Finder). Hover = subtle 50% fill;
                single-click select = full fill. */}
            <div
              className={cn(
                "relative flex w-full flex-col items-center gap-2 rounded-lg border border-transparent p-2 text-left transition-[background-color,border-color] duration-150",
                !selected && !offset && "group-hover:bg-muted/50",
                selected && "bg-muted ring-1 ring-ring/40",
                offset && "bg-muted ring-1 ring-ring/40",
              )}
            >
              {canEdit && menuWired && (
                <div className={TILE_MENU_SLOT}>
                  <ProjectFileMenu
                    file={file}
                    folders={projectFolders}
                    canEdit={canEdit}
                    canRename={renameEnabled}
                    displayName={displayName}
                    // Grid delete is confirmed at the canvas root (single →
                    // FileDeleteDialog, bulk → the shared mixed-selection dialog);
                    // a per-tile dialog inside the transformed canvas is unreliable.
                    confirmDelete={false}
                    triggerClassName={TILE_MENU_TRIGGER}
                    onRename={(nextName) => onRenameFile?.(file, nextName)}
                    onMove={(nextParentFolderId) => onMoveFile?.(file, nextParentFolderId)}
                    {...(onCopyFile && duplicateEnabled
                      ? { onDuplicate: () => onCopyFile(file, file.parentFolderId ?? null) }
                      : {})}
                    onDelete={() => onDeleteFile?.(file)}
                    {...(onGetInfo ? { onGetInfo: () => onGetInfo(file) } : {})}
                    {...(selected && bulkSelection ? { multiSelection: bulkSelection } : {})}
                  />
                </div>
              )}
              <div className="relative mx-auto h-16 w-[88px] overflow-hidden rounded-md border border-border bg-muted">
                <ProjectFileThumbnail file={file} assetFiles={assetFiles} className="size-full rounded-none border-0" />
              </div>
              {isRenaming && onRenameFile ? (
                <RenameInput
                  initial={displayName}
                  onCommit={(next) => {
                    setRenamingId(null);
                    if (next && next !== displayName) onRenameFile(file, next);
                  }}
                  onCancel={() => setRenamingId(null)}
                />
              ) : (
                <button
                  type="button"
                  title={file.name}
                  onPointerDown={(e) => e.stopPropagation()}
                  onDoubleClick={(e) => {
                    if (!canEdit || !onRenameFile || !renameEnabled) return;
                    e.stopPropagation();
                    setRenamingId(file.id);
                  }}
                  className={cn(
                    "line-clamp-2 w-full break-words bg-transparent text-center text-xs font-medium leading-tight text-foreground",
                    canEdit && onRenameFile && renameEnabled && "cursor-text",
                  )}
                >
                  {displayName}
                </button>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

interface RenameInputProps {
  initial: string;
  onCommit: (next: string) => void;
  onCancel: () => void;
}

function RenameInput({ initial, onCommit, onCancel }: RenameInputProps) {
  const [value, setValue] = useState(initial);
  const inputRef = useRef<HTMLInputElement>(null);
  // Enter calls commit() then blurs → onBlur would fire commit() again against a
  // unmounting input. Latch so commit/cancel runs exactly once.
  const doneRef = useRef(false);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const cancel = useCallback(() => {
    if (doneRef.current) return;
    doneRef.current = true;
    onCancel();
  }, [onCancel]);

  const commit = useCallback(() => {
    if (doneRef.current) return;
    const trimmed = value.trim();
    if (!trimmed) {
      doneRef.current = true;
      onCancel();
      return;
    }
    doneRef.current = true;
    onCommit(trimmed);
  }, [value, onCommit, onCancel]);

  return (
    <input
      ref={inputRef}
      type="text"
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") commit();
        else if (e.key === "Escape") cancel();
      }}
      onBlur={commit}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      className="w-full min-w-0 rounded-sm border border-foreground bg-muted px-1 py-0.5 text-center text-xs font-medium text-foreground outline-none"
      aria-label="Rename file"
    />
  );
}
