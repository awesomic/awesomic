import { useState } from "react";
import { buildDownloadUrl, type ProjectFile } from "@/api/files";
import type { ProjectFolder } from "@/api/folders";
import {
  ArrowDownTrayIcon,
  DuplicateIcon,
  FileGenericIcon,
  FolderIcon,
  MoreHorizontalIcon,
  OpenInTabIcon,
  PencilIcon,
  TrashIcon,
} from "@/components/icons";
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
import { useTabsStore } from "@/stores/tabs-store";
import { BulkSelectionMenuItems } from "./BulkSelectionMenuItems";

/** Bulk actions for the active multi-selection. Supplied when this file is one
 *  of several selected files; the menu then operates on the whole set (macOS
 *  desktop pattern) and hides single-file-only actions (Get Info / Rename). */
export interface ProjectFileMenuMultiSelection {
  count: number;
  onDeleteAll: () => void;
  onDownloadAll: () => void;
  onDuplicateAll?: () => void;
  onMoveAll: (targetFolderId: string | null) => void;
}

interface ProjectFileMenuProps {
  file: ProjectFile;
  displayName?: string;
  folders: ProjectFolder[];
  canEdit: boolean;
  /** Deleting, when it is allowed where editing is not — see ProjectListView's
   *  `canDelete`. Defaults to `canEdit`. */
  canDelete?: boolean;
  canRename?: boolean;
  onRename: (newName: string) => void | Promise<void>;
  onMove: (newParentFolderId: string | null) => void | Promise<void>;
  /** Duplicate the file in place (a copy lands in the same folder). Only files
   *  with downloadable bytes (`storagePath`) can be duplicated. */
  onDuplicate?: () => void | Promise<void>;
  onDelete: () => unknown;
  onGetInfo?: () => void;
  confirmDelete?: boolean;
  /** When set and `count > 1`, the menu acts on the whole selection. */
  multiSelection?: ProjectFileMenuMultiSelection;
  /** Extra classes for the trigger button — grid layers pass a chip background
   *  so the `…` button stays visible over image thumbnails. */
  triggerClassName?: string;
}

export function ProjectFileMenu({
  file,
  displayName,
  folders,
  canEdit,
  canDelete,
  canRename = true,
  onRename,
  onMove,
  onDuplicate,
  onDelete,
  onGetInfo,
  confirmDelete = true,
  multiSelection,
  triggerClassName,
}: ProjectFileMenuProps) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const openTab = useTabsStore((state) => state.openTab);
  const isMulti = !!multiSelection && multiSelection.count > 1;

  const handleRename = () => {
    const currentDisplayName = displayName ?? file.name;
    const next = typeof window !== "undefined" ? window.prompt("Rename file", currentDisplayName) : null;
    const trimmed = next?.trim();
    if (trimmed && trimmed !== currentDisplayName) void onRename(trimmed);
  };

  // Single-file delete only — bulk delete is owned by the shared
  // BulkSelectionMenuItems → multiSelection.onDeleteAll (the parent confirms the
  // whole mixed selection).
  const handleDelete = () => {
    if (confirmDelete) {
      setConfirmOpen(true);
      return;
    }
    void onDelete();
  };

  // The confirm Dialog is a sibling of the menu (not nested inside it): a modal
  // Dialog mounted inside a Radix DropdownMenu races the menu's pointer-events
  // teardown on close and can leave `pointer-events: none` stuck on <body>.
  // Keeping it outside makes the Dialog the sole modal layer. (Matches
  // FolderMenu.)
  return (
    <>
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            type="button"
            aria-label={`File ${file.name} actions`}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
            title="File actions"
            className={triggerClassName}
          >
            <MoreHorizontalIcon className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          sideOffset={4}
          className={cn(
            isMulti ? "w-max min-w-44 max-w-[min(20rem,90vw)]" : "w-max min-w-44",
            MOBILE_MENU_CONTENT_CLASS,
          )}
          onPointerDown={(event) => event.stopPropagation()}
        >
          {isMulti && multiSelection ? (
            <BulkSelectionMenuItems
              multiSelection={multiSelection}
              folders={folders}
              canEdit={canEdit}
              {...(canDelete === undefined ? {} : { canDelete })}
            />
          ) : (
            <>
              {onGetInfo && (
                <DropdownMenuItem onSelect={onGetInfo} className="gap-2">
                  <FileGenericIcon />
                  <span className="flex-1 truncate">Get Info</span>
                </DropdownMenuItem>
              )}
              {file.storagePath && (
                <DropdownMenuItem asChild className="gap-2">
                  <a href={buildDownloadUrl(file.id)} download={file.name} onClick={(e) => e.stopPropagation()}>
                    <ArrowDownTrayIcon />
                    <span className="flex-1 truncate">Download</span>
                  </a>
                </DropdownMenuItem>
              )}
              <DropdownMenuItem
                onSelect={() => {
                  // The files surface is the project's URL-addressable file view; the
                  // persisted files navigation already restores this file's folder.
                  // Individual project files are not URL-addressable today.
                  const path = `/projects/${encodeURIComponent(file.projectId)}/files`;
                  openTab({ kind: "file", path });
                }}
                className="gap-2"
              >
                <OpenInTabIcon />
                <span className="flex-1 truncate">Open in new tab</span>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem disabled={!canEdit || !canRename} onSelect={handleRename} className="gap-2">
                <PencilIcon />
                <span className="flex-1 truncate">Rename</span>
              </DropdownMenuItem>
              <DropdownMenuSub>
                <DropdownMenuSubTrigger disabled={!canEdit} className="gap-2">
                  <FolderIcon />
                  <span className="flex-1">Move to…</span>
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="min-w-44">
                  <FileMoveDestinations folders={folders} parentFolderId={file.parentFolderId} onMove={onMove} />
                </DropdownMenuSubContent>
              </DropdownMenuSub>
              {onDuplicate && file.storagePath && (
                <DropdownMenuItem disabled={!canEdit} onSelect={() => void onDuplicate()} className="gap-2">
                  <DuplicateIcon />
                  <span className="flex-1 truncate">Duplicate</span>
                </DropdownMenuItem>
              )}
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                disabled={!(canDelete ?? canEdit)}
                onSelect={handleDelete}
                className="gap-2 text-destructive focus:text-destructive"
              >
                <TrashIcon />
                <span className="flex-1 truncate">Delete</span>
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={`Delete "${file.name}"?`}
        description="This removes the file from the project. You can restore it with Undo after deletion."
        confirmLabel="Delete"
        destructive
        onConfirm={() => void onDelete()}
      />
    </>
  );
}

/** Radix mounts this child only when the submenu opens. Keep destination
 * traversal here so every closed file menu does not rebuild the whole tree. */
function FileMoveDestinations({
  folders,
  parentFolderId,
  onMove,
}: {
  folders: ProjectFolder[];
  parentFolderId: string | null;
  onMove: ProjectFileMenuProps["onMove"];
}) {
  return (
    <>
      <DropdownMenuItem disabled={parentFolderId === null} onSelect={() => void onMove(null)} className="gap-2">
        <FolderIcon />
        <span className="flex-1 truncate">Project root</span>
      </DropdownMenuItem>
      {folders.length > 0 && <DropdownMenuSeparator />}
      {folders.map((folder) => {
        const label = buildFolderPathLabel(folder, folders);
        return (
          <DropdownMenuItem
            key={folder.id}
            disabled={parentFolderId === folder.id}
            onSelect={() => void onMove(folder.id)}
            className="gap-2"
          >
            <FolderIcon />
            <span className="flex-1 truncate" title={label}>
              {label}
            </span>
          </DropdownMenuItem>
        );
      })}
    </>
  );
}
