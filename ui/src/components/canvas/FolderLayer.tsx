import { useCallback, useEffect, useRef, useState } from "react";
import type { ProjectFile } from "@/api/files";
import type { ProjectFolder } from "@/api/folders";
import { FolderMenu } from "@/components/canvas/FolderMenu";
import { TileRouter } from "@/components/canvas/tiles/TileRouter";
import { FileRow } from "@/components/files/FileRow";
import { ArrowsPointingOutIcon, ChatBubbleIcon, FolderIcon, FolderOpenIcon, PlusIcon } from "@/components/icons";
import { ProjectFileMenu } from "@/components/project/ProjectFileMenu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import {
  type GeneratedArtifactHeights,
  getFolderPreviewHeight,
  isFolderPreviewFile,
  shouldPreviewFileOnCanvas,
} from "@/lib/canvas-layout";

/**
 * Folders layer — bordered regions that act as containers on the canvas.
 * Each folder renders its own children (files where `parent_folder_id` =
 * this folder's id) as a compact vertical list inside the tile. The root
 * canvas no longer renders those files (see `composePlacements`), so the
 * folder is the single visual owner of its contents — drop-on-folder
 * reparenting produces exactly one visible tile per file.
 *
 * Header chrome: folder icon + name + child-count badge + `+` add-file
 * button + `⋯` 3-dots menu (rename / duplicate / move / delete). The menu
 * is hover-revealed via `group-hover` so a pristine canvas doesn't show
 * an action button on every tile.
 */

interface FolderAreaProps {
  id: string;
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface FolderLayerProps {
  folders: FolderAreaProps[];
  /** Files bucketed by `parent_folder_id`. Missing key → empty folder. */
  filesByFolderId?: Map<string, ProjectFile[]>;
  /** The WHOLE project's files, for child HTML previews resolving asset refs.
   *  NOT the folder's own children: a page inside a folder legitimately
   *  references `../images/logo.png`, and a list that cannot answer the ref
   *  makes the preview throw an error card over the whole page (#2040). */
  assetFiles: readonly ProjectFile[];
  /** Folder id that is currently a valid drop target (highlight). */
  dropTargetFolderId?: string | null;
  /** Initiates a drag for this folder. */
  onBeginDrag?: (folderId: string, e: React.PointerEvent) => void;
  /** Returns `{dx, dy}` for the folder if it's currently being dragged. */
  getDragOffset?: (folderId: string) => { dx: number; dy: number } | null;
  /** Initiates a drag for a child file rendered inside a folder. */
  onBeginFileDrag?: (fileId: string, e: React.PointerEvent) => void;
  /** Returns `{dx, dy}` for a child file if it's currently being dragged. */
  getFileDragOffset?: (fileId: string) => { dx: number; dy: number } | null;
  /** Converts screen-space pointer deltas to canvas-space transforms while zoomed. */
  dragScale?: number;
  /** Initiates bottom-right resize for this folder. */
  onBeginResize?: (folderId: string, e: React.PointerEvent) => void;
  /** Add-file affordance in the folder header — when wired, renders a "+"
   *  button that opens the project's file picker scoped to this folder. */
  onAddFile?: (folderId: string) => void;
  /** Click on a child row → open inspector. */
  onSelectFile?: (file: ProjectFile) => void;
  onOpenGeneratedFile?: (file: ProjectFile) => void;
  onSetFilePreview?: (file: ProjectFile, preview: boolean) => void;
  onGeneratedArtifactHeightChange?: (fileId: string, height: number) => void;
  generatedArtifactHeights?: GeneratedArtifactHeights;
  /** All folders in the project — powers the Move-to submenu in the 3-dots
   *  menu. When omitted the menu is not rendered. */
  projectFolders?: ProjectFolder[];
  /** Commit a rename — caller persists via folders-store.renameFolder. */
  onRenameFolder?: (folderId: string, newName: string) => void;
  /** Trigger a shell-only duplicate — caller persists via folders-store. */
  onDuplicateFolder?: (folderId: string) => void;
  /** Move the folder under `newParentFolderId` (or `null` for project root). */
  onMoveFolder?: (folderId: string, newParentFolderId: string | null) => void;
  /** Soft-delete the folder — caller shows the native confirm in `FolderMenu`. */
  onDeleteFolder?: (folderId: string) => void;
  onRenameFile?: (file: ProjectFile, newName: string) => void;
  onMoveFile?: (file: ProjectFile, newParentFolderId: string | null) => void;
  onDeleteFile?: (file: ProjectFile) => void;
  /** Disables write actions in the menu (view-only projects). */
  canEdit?: boolean;
  className?: string;
}

const EMPTY_CHILDREN: ProjectFile[] = [];
const EMPTY_PROJECT_FOLDERS: ProjectFolder[] = [];

export function FolderLayer({
  folders,
  filesByFolderId,
  assetFiles,
  dropTargetFolderId = null,
  onBeginDrag,
  getDragOffset,
  onBeginFileDrag,
  getFileDragOffset,
  dragScale = 1,
  onBeginResize,
  onAddFile,
  onSelectFile,
  onOpenGeneratedFile,
  onSetFilePreview,
  onGeneratedArtifactHeightChange,
  generatedArtifactHeights,
  projectFolders = EMPTY_PROJECT_FOLDERS,
  onRenameFolder,
  onDuplicateFolder,
  onMoveFolder,
  onDeleteFolder,
  onRenameFile,
  onMoveFile,
  onDeleteFile,
  canEdit = true,
  className,
}: FolderLayerProps) {
  // Rename mode is tile-local: at most one folder in rename mode at a time
  // (matches Finder / Google Drive). Escape cancels, Enter or blur commits.
  const [renamingId, setRenamingId] = useState<string | null>(null);

  const folderMenuWired = !!onRenameFolder && !!onDuplicateFolder && !!onMoveFolder && !!onDeleteFolder;
  const fileMenuWired = !!onRenameFile && !!onMoveFile && !!onDeleteFile;

  return (
    <div className={cn("pointer-events-none absolute inset-0", className)}>
      {folders.map((folder) => {
        const offset = getDragOffset?.(folder.id) ?? null;
        const children = filesByFolderId?.get(folder.id) ?? EMPTY_CHILDREN;
        const isDropTarget = dropTargetFolderId === folder.id;
        const isChildDragging = children.some((file) => getFileDragOffset?.(file.id));
        const Icon = children.length > 0 ? FolderOpenIcon : FolderIcon;
        const isRenaming = renamingId === folder.id;
        const currentParentFolderId = projectFolders.find((f) => f.id === folder.id)?.parentFolderId ?? null;
        return (
          <div
            key={folder.id}
            data-folder-id={folder.id}
            onPointerDown={(e) => {
              if (!onBeginDrag) return;
              if (isRenaming) return; // don't start a drag while editing
              e.stopPropagation();
              onBeginDrag(folder.id, e);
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
              zIndex: offset || isChildDragging ? 1000 : 0,
            }}
            // Card itself is NOT overflow-hidden — the 3-dots menu popup
            // needs to escape the card's bounds to be readable. The
            // children `<ul>` below has its own `overflow-y-auto` for
            // scrolling files within. QA caught this as menu items
            // getting clipped by the card edge (Sprint 3 §1).
            className={cn(
              "group pointer-events-auto flex flex-col rounded-lg border border-dashed border-border bg-muted/40 transition-[border-color,background-color,box-shadow] duration-150 hover:border-border-accent hover:bg-muted/50",
              isDropTarget && "border-solid border-foreground bg-foreground/15 shadow-hover ring-2 ring-ring/30",
              (offset || isChildDragging) &&
                "border-solid border-foreground bg-foreground/20 shadow-hover ring-2 ring-ring/40",
              onBeginDrag && !isRenaming && (offset ? "cursor-grabbing" : "cursor-grab"),
            )}
          >
            <header className="flex shrink-0 items-center gap-1.5 px-3 py-2 text-sm font-semibold text-foreground">
              <Icon />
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
                  className={cn(
                    "flex-1 truncate bg-transparent p-0 text-left",
                    canEdit && onRenameFolder && "cursor-text",
                  )}
                  onDoubleClick={(e) => {
                    if (!canEdit || !onRenameFolder) return;
                    e.stopPropagation();
                    setRenamingId(folder.id);
                  }}
                  title={folder.name}
                >
                  {folder.name}
                </button>
              )}
              <span className="font-mono text-xs font-medium tabular-nums text-muted-foreground">
                {children.length}
              </span>
              {onAddFile && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      aria-label={`Add file to ${folder.name}`}
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        onAddFile(folder.id);
                      }}
                      className="inline-flex h-6 w-6 items-center justify-center rounded border border-border text-muted-foreground transition-colors hover:border-border-accent hover:bg-muted/50 hover:text-foreground"
                    >
                      <PlusIcon />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>Add file to this folder</TooltipContent>
                </Tooltip>
              )}
              {folderMenuWired && canEdit && (
                <FolderMenu
                  folderId={folder.id}
                  folderName={folder.name}
                  projectFolders={projectFolders}
                  currentParentFolderId={currentParentFolderId}
                  onRename={() => setRenamingId(folder.id)}
                  onDuplicate={() => onDuplicateFolder(folder.id)}
                  onMove={(nextParent) => onMoveFolder(folder.id, nextParent)}
                  onDelete={() => onDeleteFolder(folder.id)}
                />
              )}
            </header>
            {children.length > 0 && (
              <ul
                className={cn(
                  "flex min-h-0 flex-1 flex-col gap-1.5 px-2 pb-2",
                  isChildDragging ? "overflow-visible" : "overflow-y-auto",
                )}
                onPointerDown={(e) => e.stopPropagation()}
              >
                {children.map((file) => {
                  const fileOffset = getFileDragOffset?.(file.id) ?? null;
                  const fileTransform = fileOffset
                    ? `translate3d(${fileOffset.dx * dragScale}px, ${fileOffset.dy * dragScale}px, 0)`
                    : undefined;
                  return (
                    <li
                      key={file.id}
                      onPointerDown={(e) => {
                        e.stopPropagation();
                        onBeginFileDrag?.(file.id, e);
                      }}
                      style={{
                        transform: fileTransform,
                        willChange: fileOffset ? "transform" : undefined,
                        zIndex: fileOffset ? 1000 : undefined,
                      }}
                      className={cn(fileOffset && "relative")}
                    >
                      {shouldPreviewFileOnCanvas(file) ? (
                        <div
                          role="button"
                          tabIndex={0}
                          onClick={() => onSelectFile?.(file)}
                          onKeyDown={(e) => {
                            if (e.key !== "Enter" && e.key !== " ") return;
                            e.preventDefault();
                            onSelectFile?.(file);
                          }}
                          className="group/preview relative block w-full rounded-md bg-transparent p-0 text-left transition-shadow hover:shadow-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-primary"
                          style={{ height: getFolderPreviewHeight(file, generatedArtifactHeights) }}
                        >
                          <TileRouter
                            file={file}
                            assetFiles={assetFiles}
                            onGeneratedArtifactHeightChange={onGeneratedArtifactHeightChange}
                            previewFit="contain"
                            className="h-full w-full"
                          />
                          <div className="absolute top-2 right-2 z-20 flex items-center gap-1 opacity-0 transition-opacity group-hover/preview:opacity-100">
                            {canEdit && fileMenuWired && (
                              <ProjectFileMenu
                                file={file}
                                folders={projectFolders}
                                canEdit={canEdit}
                                confirmDelete={false}
                                onRename={(nextName) => onRenameFile?.(file, nextName)}
                                onMove={(nextParentFolderId) => onMoveFile?.(file, nextParentFolderId)}
                                onDelete={() => onDeleteFile?.(file)}
                              />
                            )}
                            {file.kind === "generated_artifact" && onOpenGeneratedFile && (
                              <>
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <button
                                      type="button"
                                      onPointerDown={(e) => e.stopPropagation()}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        onOpenGeneratedFile(file);
                                      }}
                                      className="inline-flex h-7 items-center gap-1 rounded-sm border border-border bg-background/85 px-2 text-[11px] font-medium text-muted-foreground shadow-soft backdrop-blur hover:border-border-accent hover:bg-muted/50 hover:text-foreground"
                                    >
                                      <ArrowsPointingOutIcon className="size-3.5" />
                                      Preview
                                    </button>
                                  </TooltipTrigger>
                                  <TooltipContent>Open full preview</TooltipContent>
                                </Tooltip>
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <button
                                      type="button"
                                      onPointerDown={(e) => e.stopPropagation()}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        onOpenGeneratedFile(file);
                                      }}
                                      className="inline-flex h-7 items-center gap-1 rounded-sm border border-border bg-background/85 px-2 text-[11px] font-medium text-muted-foreground shadow-soft backdrop-blur hover:border-border-accent hover:bg-muted/50 hover:text-foreground"
                                    >
                                      <ChatBubbleIcon className="size-3.5" />
                                      Comment
                                    </button>
                                  </TooltipTrigger>
                                  <TooltipContent>Open full preview to leave a comment</TooltipContent>
                                </Tooltip>
                              </>
                            )}
                            {onSelectFile && (
                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <button
                                    type="button"
                                    onPointerDown={(e) => e.stopPropagation()}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onSelectFile(file);
                                    }}
                                    className="h-7 rounded-sm border border-border bg-background/85 px-2 text-[11px] font-medium text-muted-foreground shadow-soft backdrop-blur hover:border-border-accent hover:bg-muted/50 hover:text-foreground"
                                  >
                                    Info
                                  </button>
                                </TooltipTrigger>
                                <TooltipContent>Show file info</TooltipContent>
                              </Tooltip>
                            )}
                            {onSetFilePreview && (
                              <button
                                type="button"
                                onPointerDown={(e) => e.stopPropagation()}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onSetFilePreview(file, false);
                                }}
                                className="h-7 rounded-sm border border-border bg-background/85 px-2 text-[11px] font-medium text-muted-foreground shadow-soft backdrop-blur hover:border-border-accent hover:bg-muted/50 hover:text-foreground"
                              >
                                Card
                              </button>
                            )}
                          </div>
                        </div>
                      ) : (
                        <div className="group/row flex items-center gap-1">
                          <FileRow
                            file={file}
                            {...(onSelectFile ? { onClick: onSelectFile } : {})}
                            className="min-w-0 flex-1"
                          />
                          {isFolderPreviewFile(file) && onSetFilePreview && (
                            <button
                              type="button"
                              onPointerDown={(e) => e.stopPropagation()}
                              onClick={(e) => {
                                e.stopPropagation();
                                onSetFilePreview(file, true);
                              }}
                              className="shrink-0 rounded-sm border border-border px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground opacity-0 transition-opacity hover:border-border-accent hover:bg-muted/50 hover:text-foreground group-hover/row:opacity-100"
                            >
                              Preview
                            </button>
                          )}
                          {canEdit && fileMenuWired && (
                            <ProjectFileMenu
                              file={file}
                              folders={projectFolders}
                              canEdit={canEdit}
                              confirmDelete={false}
                              onRename={(nextName) => onRenameFile?.(file, nextName)}
                              onMove={(nextParentFolderId) => onMoveFile?.(file, nextParentFolderId)}
                              onDelete={() => onDeleteFile?.(file)}
                            />
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            {onBeginResize && canEdit && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    aria-label={`Resize ${folder.name}`}
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      onBeginResize(folder.id, e);
                    }}
                    className="absolute right-1 bottom-1 h-5 w-5 cursor-nwse-resize rounded-sm border-r-2 border-b-2 border-border-accent opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  />
                </TooltipTrigger>
                <TooltipContent>Resize folder</TooltipContent>
              </Tooltip>
            )}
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

  useEffect(() => {
    // Auto-focus + select-all so Rename → type replaces the old name by
    // default, matching Finder / Google Drive rename UX.
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const commit = useCallback(() => {
    const trimmed = value.trim();
    if (!trimmed) {
      onCancel();
      return;
    }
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
        else if (e.key === "Escape") onCancel();
      }}
      onBlur={commit}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      className="flex-1 min-w-0 rounded-sm border border-foreground bg-muted px-1.5 py-0.5 text-sm font-semibold text-foreground outline-none"
      aria-label="Rename folder"
    />
  );
}
