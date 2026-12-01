import { useState } from "react";
import type { ProjectFolder } from "@/api/folders";
import { CopyIcon, FileGenericIcon, FolderIcon, MoreHorizontalIcon, PencilIcon, TrashIcon } from "@/components/icons";
import { BulkSelectionMenuItems } from "@/components/project/BulkSelectionMenuItems";
import type { ProjectFileMenuMultiSelection } from "@/components/project/ProjectFileMenu";
import {
  Button,
  ConfirmDialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { MOBILE_MENU_CONTENT_CLASS } from "@/components/ui/mobile-menu";
import { buildFolderPathLabel } from "@/lib/folder-path";

/**
 * 3-dots menu for folder cards on the canvas.
 *
 * Actions: Rename (inline swap → caller shows input), Duplicate, Move to…
 * (submenu of sibling folders), Delete (destructive, AlertDialog confirm).
 * When `multiSelection` is supplied and spans 2+ items, the menu switches to
 * bulk actions over the WHOLE selection (files + folders) — shared with the
 * file menu so deleting/duplicating/moving works from any selected tile.
 */

export interface FolderMenuProps {
  folderId: string;
  folderName: string;
  /** All folders in the same project — powers the Move-to submenu. */
  projectFolders: ProjectFolder[];
  /** Current parent of this folder (null = project root). */
  currentParentFolderId: string | null;
  onRename: () => void;
  onDuplicate: () => void;
  onMove: (newParentFolderId: string | null) => void;
  onDelete: () => void;
  onGetInfo?: () => void;
  disabled?: boolean;
  /** When false, Delete calls `onDelete` directly and the caller owns the
   *  confirmation (the grid routes folder delete through a top-level dialog —
   *  a per-tile dialog inside the transformed canvas is unreliable to click). */
  confirmDelete?: boolean;
  /** When set and `count > 1`, the menu acts on the whole mixed selection. */
  multiSelection?: ProjectFileMenuMultiSelection;
  /** Extra classes for the trigger button — grid layers pass a chip background
   *  so the `…` button stays visible over the folder icon. */
  triggerClassName?: string;
}

export function FolderMenu({
  folderId,
  folderName,
  projectFolders,
  currentParentFolderId,
  onRename,
  onDuplicate,
  onMove,
  onDelete,
  onGetInfo,
  disabled = false,
  confirmDelete = true,
  multiSelection,
  triggerClassName,
}: FolderMenuProps) {
  const isMulti = !!multiSelection && multiSelection.count > 1;
  // Disallow moving a folder into itself or into its own descendants. For v1
  // the check is "not self" — descendant cycle detection stays server-side
  // (PATCH /folders rejects with a ValidationError). Keeps the client simple
  // and the guarantee authoritative.
  const moveTargets = projectFolders.filter((f) => f.id !== folderId);
  const [confirmOpen, setConfirmOpen] = useState(false);

  // The confirm Dialog is rendered as a sibling of the menu (not nested inside
  // it). A modal Dialog mounted *inside* a Radix DropdownMenu races the menu's
  // own pointer-events teardown on close, leaving `pointer-events: none` stuck
  // on <body> — the confirm button then ignores real clicks and stray clicks
  // fall through onto folder tiles (deleting the wrong folder). Keeping the
  // Dialog outside the menu tree makes it the sole modal layer. `modal={false}`
  // on the menu keeps it from locking the body in the first place.
  return (
    <>
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild disabled={disabled}>
          <Button
            variant="ghost"
            size="icon-sm"
            type="button"
            aria-label={`Folder ${folderName} actions`}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            title="Folder actions"
            className={triggerClassName}
          >
            <MoreHorizontalIcon className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          sideOffset={4}
          className={cn(
            isMulti ? "w-max min-w-44 max-w-[min(20rem,90vw)]" : "min-w-[180px]",
            MOBILE_MENU_CONTENT_CLASS,
          )}
          onPointerDown={(e) => e.stopPropagation()}
        >
          {isMulti && multiSelection ? (
            <BulkSelectionMenuItems multiSelection={multiSelection} folders={projectFolders} canEdit={!disabled} />
          ) : (
            <>
              {onGetInfo && (
                <DropdownMenuItem onSelect={onGetInfo} className="gap-2">
                  <FileGenericIcon />
                  <span className="flex-1">Get Info</span>
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onSelect={onRename} className="gap-2">
                <PencilIcon />
                <span className="flex-1">Rename</span>
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={onDuplicate} className="gap-2">
                <CopyIcon />
                <span className="flex-1">Duplicate</span>
              </DropdownMenuItem>
              <DropdownMenuSub>
                <DropdownMenuSubTrigger className="gap-2">
                  <FolderIcon />
                  <span className="flex-1">Move to…</span>
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="min-w-[200px]">
                  <DropdownMenuItem
                    disabled={currentParentFolderId === null}
                    onSelect={() => onMove(null)}
                    className="gap-2"
                  >
                    <FolderIcon />
                    <span className="flex-1">Project root</span>
                  </DropdownMenuItem>
                  {moveTargets.length > 0 && <DropdownMenuSeparator />}
                  {moveTargets.map((f) => {
                    const label = buildFolderPathLabel(f, projectFolders);
                    return (
                      <DropdownMenuItem
                        key={f.id}
                        disabled={currentParentFolderId === f.id}
                        onSelect={() => onMove(f.id)}
                        className="gap-2"
                      >
                        <FolderIcon />
                        <span className="flex-1 truncate" title={label}>
                          {label}
                        </span>
                      </DropdownMenuItem>
                    );
                  })}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                onSelect={() => (confirmDelete ? setConfirmOpen(true) : onDelete())}
                className="gap-2 text-destructive focus:text-destructive"
              >
                <TrashIcon />
                <span className="flex-1">Delete</span>
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={`Delete "${folderName}"?`}
        description="This also removes the files inside the folder."
        confirmLabel="Delete"
        destructive
        onConfirm={onDelete}
      />
    </>
  );
}
