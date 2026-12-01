import { useCallback, useEffect, useRef, useState } from "react";
import type { ProjectFolder } from "@/api/folders";
import folderEmpty from "@/assets/folder/folder-empty.svg";
import folderFilled from "@/assets/folder/folder-filled.svg";
import { FolderMenu } from "@/components/canvas/FolderMenu";
import type { ProjectFileMenuMultiSelection } from "@/components/project/ProjectFileMenu";
import { cn } from "@/components/ui/cn";
import { TILE_MENU_SLOT, TILE_MENU_TRIGGER } from "@/lib/canvas-layout";

/**
 * Finder-style folder layer — each folder at the current level renders as a
 * small icon tile (SVG icon + label) on the transformable surface. Double-click
 * navigates into the folder; the `…` menu (rename / duplicate / move / delete)
 * appears on hover. Drag-to-reposition + drop-target highlight mirror
 * `FileLayer` so a file dragged over an icon reparents into it.
 */

export interface FolderIconAreaProps {
  id: string;
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Direct child count (files + subfolders). Drives empty vs filled icon. */
  childCount: number;
  /** Synthetic generated-path folders are navigation-only projections. */
  virtualPath?: readonly string[];
}

interface FolderIconLayerProps {
  folders: FolderIconAreaProps[];
  /** Folder id currently a valid drop target for a dragged file (highlight). */
  dropTargetFolderId?: string | null;
  /** A just-created folder to start in inline-rename mode (macOS Finder
   *  pattern): the tile scrolls into view + its name field focuses with text
   *  selected. Cleared via `onAutoRenameConsumed` once applied. */
  autoRenameFolderId?: string | null;
  onAutoRenameConsumed?: () => void;
  /** Initiates a drag for this folder. */
  onBeginDrag?: (folderId: string, e: React.PointerEvent) => void;
  /** Returns `{dx, dy}` for the folder if it's currently being dragged. */
  getDragOffset?: (folderId: string) => { dx: number; dy: number } | null;
  /** Converts screen-space pointer deltas to canvas-space transforms while zoomed. */
  dragScale?: number;
  /** Folder ids rendered as selected (multi-selection). */
  selectedFolderIds?: ReadonlySet<string>;
  /** Single-click → select this folder (event carries Cmd/Shift modifiers). */
  onSelectFolder?: (folderId: string, e: React.MouseEvent) => void;
  /** Double-click → navigate into this folder. */
  onOpenFolder?: (folder: FolderIconAreaProps) => void;
  /** All folders in the project — powers the Move-to submenu. */
  projectFolders?: ProjectFolder[];
  onRenameFolder?: (folderId: string, newName: string) => void;
  onDuplicateFolder?: (folderId: string) => void;
  onMoveFolder?: (folderId: string, newParentFolderId: string | null) => void;
  onDeleteFolder?: (folderId: string) => void;
  /** Unified bulk actions over the WHOLE selection (files + folders). Non-null
   *  only when 2+ tiles are selected; shown in any selected folder's `…` menu. */
  bulkSelection?: ProjectFileMenuMultiSelection | null;
  onGetInfo?: (folderId: string) => void;
  canEdit?: boolean;
  className?: string;
}

const EMPTY_PROJECT_FOLDERS: ProjectFolder[] = [];

export function FolderIconLayer({
  folders,
  dropTargetFolderId = null,
  autoRenameFolderId = null,
  onAutoRenameConsumed,
  onBeginDrag,
  getDragOffset,
  dragScale = 1,
  selectedFolderIds,
  onSelectFolder,
  onOpenFolder,
  projectFolders = EMPTY_PROJECT_FOLDERS,
  onRenameFolder,
  onDuplicateFolder,
  onMoveFolder,
  onDeleteFolder,
  bulkSelection,
  onGetInfo,
  canEdit = true,
  className,
}: FolderIconLayerProps) {
  const folderMenuWired = !!onRenameFolder && !!onDuplicateFolder && !!onMoveFolder && !!onDeleteFolder;
  // Inline rename mode is tile-local — at most one folder editing at a time.
  const [renamingId, setRenamingId] = useState<string | null>(null);
  // Hovered tile raises above neighbours so overlapping folders (and their `…`
  // menu) stay reachable — fixes a new/overlapping folder hiding the one below.
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);

  // A just-created folder enters rename mode automatically and scrolls into
  // view (the RenameInput focuses + selects its text on mount, so the user
  // types to replace the placeholder). Only fire when the target is actually
  // present at this level, then signal the parent to clear the prop.
  useEffect(() => {
    if (!autoRenameFolderId || !onRenameFolder) return;
    if (!folders.some((f) => f.id === autoRenameFolderId)) return;
    setRenamingId(autoRenameFolderId);
    rootRef.current
      ?.querySelector<HTMLElement>(`[data-folder-id="${CSS.escape(autoRenameFolderId)}"]`)
      ?.scrollIntoView({ block: "nearest" });
    onAutoRenameConsumed?.();
  }, [autoRenameFolderId, folders, onRenameFolder, onAutoRenameConsumed]);

  return (
    <div ref={rootRef} className={cn("pointer-events-none absolute inset-0", className)}>
      {folders.map((folder) => {
        const offset = getDragOffset?.(folder.id) ?? null;
        const isDropTarget = dropTargetFolderId === folder.id;
        const icon = folder.childCount > 0 ? folderFilled : folderEmpty;
        const currentParentFolderId = projectFolders.find((f) => f.id === folder.id)?.parentFolderId ?? null;
        const isRenaming = renamingId === folder.id;
        const isSelected = selectedFolderIds?.has(folder.id) ?? false;
        const isVirtual = folder.virtualPath !== undefined;
        return (
          <div
            key={folder.id}
            data-folder-id={folder.id}
            role="button"
            tabIndex={0}
            aria-label={`Open folder ${folder.name}`}
            onPointerEnter={() => setHoveredId(folder.id)}
            onPointerLeave={() => setHoveredId((cur) => (cur === folder.id ? null : cur))}
            onPointerDown={(e) => {
              if (!onBeginDrag || isVirtual) return;
              if (isRenaming) return;
              e.stopPropagation();
              onBeginDrag(folder.id, e);
            }}
            onClick={(e) => {
              if (isRenaming) return;
              e.stopPropagation();
              if (!isVirtual) onSelectFolder?.(folder.id, e);
            }}
            onDoubleClick={(e) => {
              e.stopPropagation();
              onOpenFolder?.(folder);
            }}
            onKeyDown={(e) => {
              if (isRenaming) return;
              if (e.key !== "Enter" && e.key !== " ") return;
              e.preventDefault();
              onOpenFolder?.(folder);
            }}
            style={{
              position: "absolute",
              left: folder.x,
              top: folder.y,
              width: folder.w,
              height: folder.h,
              transform: offset ? `translate3d(${offset.dx * dragScale}px, ${offset.dy * dragScale}px, 0)` : undefined,
              willChange: offset ? "transform" : undefined,
              touchAction: "none",
              zIndex: offset ? 1000 : hoveredId === folder.id ? 30 : 0,
            }}
            className={cn(
              "group pointer-events-auto flex flex-col items-center",
              onBeginDrag && !isVirtual && !offset && "cursor-grab",
              offset && "cursor-grabbing",
            )}
          >
            {/* Highlight hugs the icon+label so a 1-line name doesn't leave a
                tall empty selection block (macOS Finder). Hover = subtle 50%
                fill; single-click select = full fill. */}
            <div
              className={cn(
                "relative flex w-full flex-col items-center gap-2 rounded-lg border border-transparent p-2 transition-[background-color,border-color] duration-150",
                !isSelected && !offset && !isDropTarget && "group-hover:bg-muted/50",
                isSelected && "bg-muted ring-1 ring-ring/40",
                isDropTarget && "bg-accent text-accent-foreground ring-2 ring-ring/30",
                offset && "bg-accent text-accent-foreground ring-2 ring-ring/30",
              )}
            >
              {folderMenuWired && canEdit && !isVirtual && (
                <div className={TILE_MENU_SLOT}>
                  <FolderMenu
                    folderId={folder.id}
                    folderName={folder.name}
                    projectFolders={projectFolders}
                    currentParentFolderId={currentParentFolderId}
                    triggerClassName={TILE_MENU_TRIGGER}
                    confirmDelete={false}
                    onRename={() => setRenamingId(folder.id)}
                    onDuplicate={() => onDuplicateFolder?.(folder.id)}
                    onMove={(nextParent) => onMoveFolder?.(folder.id, nextParent)}
                    onDelete={() => onDeleteFolder?.(folder.id)}
                    {...(isSelected && bulkSelection ? { multiSelection: bulkSelection } : {})}
                    {...(onGetInfo ? { onGetInfo: () => onGetInfo(folder.id) } : {})}
                  />
                </div>
              )}
              <div className="relative flex w-full items-center justify-center">
                <img src={icon} alt="" draggable={false} className="pointer-events-none h-16 w-auto select-none" />
              </div>
              {isRenaming && onRenameFolder ? (
                <RenameInput
                  initial={folder.name}
                  onCommit={(next) => {
                    setRenamingId(null);
                    if (next && next !== folder.name) onRenameFolder(folder.id, next);
                  }}
                  onCancel={() => setRenamingId(null)}
                />
              ) : (
                <button
                  type="button"
                  title={folder.name}
                  onPointerDown={(e) => e.stopPropagation()}
                  onDoubleClick={(e) => {
                    if (!canEdit || !onRenameFolder || isVirtual) return;
                    e.stopPropagation();
                    setRenamingId(folder.id);
                  }}
                  className={cn(
                    "line-clamp-2 w-full bg-transparent text-center text-xs font-medium leading-tight break-words text-foreground",
                    canEdit && onRenameFolder && !isVirtual && "cursor-text",
                  )}
                >
                  {folder.name}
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
  // Enter calls commit() then blurs → onBlur would fire commit() again against an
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
      aria-label="Rename folder"
    />
  );
}
