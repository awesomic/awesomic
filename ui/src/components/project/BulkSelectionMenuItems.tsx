import type { ProjectFolder } from "@/api/folders";
import { ArrowDownTrayIcon, DuplicateIcon, FolderIcon, TrashIcon } from "@/components/icons";
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/components/ui";
import { buildFolderPathLabel } from "@/lib/folder-path";
import type { ProjectFileMenuMultiSelection } from "./ProjectFileMenu";

/**
 * Bulk actions for a multi-selection, shared by the file menu AND the folder
 * menu so a selection spanning BOTH files and folders is acted on as one set
 * from whichever tile's `…` menu the user opens. The handlers in
 * `multiSelection` operate on the entire selection; `onDeleteAll` is expected to
 * open the owner's confirm dialog (no confirm is rendered here).
 */
export function BulkSelectionMenuItems({
  multiSelection,
  folders,
  canEdit,
  canDelete,
}: {
  multiSelection: ProjectFileMenuMultiSelection;
  folders: ProjectFolder[];
  canEdit: boolean;
  /** Deleting, when allowed where editing is not — see ProjectListView's
   *  `canDelete`. Defaults to `canEdit`. */
  canDelete?: boolean;
}) {
  const count = multiSelection.count;
  const itemWord = count === 1 ? "item" : "items";
  return (
    <>
      <DropdownMenuItem onSelect={() => multiSelection.onDownloadAll()} className="gap-2">
        <ArrowDownTrayIcon />
        <span className="flex-1 whitespace-nowrap">{`Download ${count} ${itemWord}`}</span>
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuSub>
        <DropdownMenuSubTrigger disabled={!canEdit} className="gap-2">
          <FolderIcon />
          <span className="flex-1 whitespace-nowrap">{`Move ${count} ${itemWord} to…`}</span>
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="min-w-44">
          <DropdownMenuItem onSelect={() => multiSelection.onMoveAll(null)} className="gap-2">
            <FolderIcon />
            <span className="flex-1 truncate">Project root</span>
          </DropdownMenuItem>
          {folders.length > 0 && <DropdownMenuSeparator />}
          {folders.map((folder) => {
            const label = buildFolderPathLabel(folder, folders);
            return (
              <DropdownMenuItem key={folder.id} onSelect={() => multiSelection.onMoveAll(folder.id)} className="gap-2">
                <FolderIcon />
                <span className="flex-1 truncate" title={label}>
                  {label}
                </span>
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuSubContent>
      </DropdownMenuSub>
      {multiSelection.onDuplicateAll && (
        <DropdownMenuItem disabled={!canEdit} onSelect={() => multiSelection.onDuplicateAll?.()} className="gap-2">
          <DuplicateIcon />
          <span className="flex-1 whitespace-nowrap">{`Duplicate ${count} ${itemWord}`}</span>
        </DropdownMenuItem>
      )}
      <DropdownMenuSeparator />
      <DropdownMenuItem
        variant="destructive"
        disabled={!(canDelete ?? canEdit)}
        onSelect={() => multiSelection.onDeleteAll()}
        className="gap-2 text-destructive focus:text-destructive"
      >
        <TrashIcon />
        <span className="flex-1 whitespace-nowrap">{`Delete ${count} ${itemWord}`}</span>
      </DropdownMenuItem>
    </>
  );
}
