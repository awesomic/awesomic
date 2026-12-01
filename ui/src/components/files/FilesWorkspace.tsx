import { ArrowDownUp, FilePlus, Filter, FolderPlus, LayoutGridIcon, Rows3Icon, Search, X } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";

import { GridSortIcon } from "@/components/icons";
import { useMobileViewport } from "@/components/project/recents-mobile/use-mobile-viewport";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  ToggleGroup,
  ToggleGroupItem,
} from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { MOBILE_MENU_CONTENT_CLASS } from "@/components/ui/mobile-menu";
import type { FileUploadManager } from "@/hooks/use-file-upload";
import { TABLET_TOUCH_TOOLBAR } from "@/lib/tablet-touch";
import {
  type FilesSortDir,
  type FilesSortKey,
  type FilesSourceFilter,
  useFilesNavStore,
} from "@/stores/files-nav-store";
import type { FilesViewMode } from "@/stores/files-view-store";
import { FileUploadStatusPanel } from "./FileUploadStatusPanel";
import { shouldShowWorkspaceNativeBadge } from "./files-workspace-badge";

interface FilesWorkspaceProps {
  view: FilesViewMode;
  onViewChange: (view: FilesViewMode) => void;
  /** Marks projects whose Files surface is backed by the canonical workspace. */
  workspaceModelEnabled?: boolean;
  /** Free-positioning canvas (grid view). */
  grid: ReactNode;
  /** Sorted list browser (list view). */
  list: ReactNode;
  /** List view write actions. The grid's "New folder"/"Add file" create inside
   *  the current folder via store-registered actions; the list routes through
   *  these, passing the folder the user has navigated into (`parentFolderId`,
   *  null = project root). Omitted for viewers (read-only). */
  listActions?: {
    newFolder: (parentFolderId: string | null) => void;
    addFile: (parentFolderId: string | null) => void;
  };
  uploadManager?: Pick<FileUploadManager, "uploads" | "cancel" | "clearDone">;
  /** The project's computer is starting; the upload tray says so while an upload waits for it. */
  computerStarting?: boolean;
  /** Status bar pinned under both views — what the project holds and weighs. */
  footer?: ReactNode;
}

/**
 * Unified Files tab (§27 F1): merges the former Canvas and Files tabs into one
 * Finder-like surface. A toolbar switches between the free-positioning canvas
 * (grid) and the sortable list. Both views reuse the existing components; this
 * shell only owns the chrome, so chat and project pages share identical UX.
 */
export function FilesWorkspace({
  view,
  onViewChange,
  workspaceModelEnabled = false,
  grid,
  list,
  listActions,
  uploadManager,
  computerStarting = false,
  footer,
}: FilesWorkspaceProps): ReactNode {
  // Avoid paying for both large file surfaces on first paint. Once a view has
  // been visited it stays mounted, preserving scroll/selection state and the
  // no-refetch behavior that motivated the original hidden-view approach.
  const mobile = useMobileViewport();
  const [gridMounted, setGridMounted] = useState(view === "grid");
  const [listMounted, setListMounted] = useState(view === "list");
  useEffect(() => {
    if (view === "grid") setGridMounted(true);
    else setListMounted(true);
  }, [view]);

  return (
    <div data-testid="files-workspace" className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {mobile ? (
        /* Two rows a phone can actually read: what you look through the files
           with on the first, what you add to them with on the second. */
        <div className="flex shrink-0 flex-col gap-1.5 border-b border-border px-3 py-2 [&_button]:h-11! [&_button]:px-3.5! [&_button]:text-sm! [&_svg]:size-4">
          <div className="flex items-center gap-1.5">
            <FilesSearch className="h-11! min-w-0 flex-1" />
            <FilesFilterMenu />
            <FilesViewSwitcher view={view} onViewChange={onViewChange} />
          </div>
          <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto">
            <FilesToolbarActions view={view} withFilter={false} {...(listActions ? { listActions } : {})} />
          </div>
        </div>
      ) : (
        <div
          className={cn(
            "flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2",
            TABLET_TOUCH_TOOLBAR,
          )}
        >
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {/* Under a finger the field matches the 40px buttons, its text at iOS's no-zoom 16px. */}
            <FilesSearch className="not-phone:pointer-coarse:h-10! not-phone:pointer-coarse:[&_input]:text-base!" />
            {shouldShowWorkspaceNativeBadge(view, workspaceModelEnabled) && (
              <div className="flex items-center gap-2">
                <span className="text-xs text-muted-foreground">Edit files in chat</span>
                <span className="rounded-full bg-primary px-2 py-0.5 text-xs font-medium text-primary-foreground">
                  Workspace-native
                </span>
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            <FilesToolbarActions view={view} {...(listActions ? { listActions } : {})} />
            <FilesViewSwitcher view={view} onViewChange={onViewChange} />
          </div>
        </div>
      )}
      {/* Mount each view on first use, then keep it mounted behind `hidden` so
          switching preserves state without eagerly building both large trees. */}
      <div
        // transform+isolate scopes the canvas's internal `fixed` overlays
        // (G-hint, FileInspector, rubber-band) to this wrapper so they stop
        // overlapping page chrome.
        className={cn(
          "relative isolate min-h-0 flex-1 overflow-hidden bg-background [transform:translateZ(0)]",
          view !== "grid" && "hidden",
        )}
      >
        {gridMounted || view === "grid" ? grid : null}
      </div>
      <div className={cn("min-h-0 flex-1 overflow-hidden", view !== "list" && "hidden")}>
        {listMounted || view === "list" ? list : null}
      </div>
      {footer}
      {uploadManager && (
        <FileUploadStatusPanel
          uploads={uploadManager.uploads}
          onCancel={uploadManager.cancel}
          onClearDone={uploadManager.clearDone}
          computerStarting={computerStarting}
        />
      )}
    </div>
  );
}

const SORT_OPTIONS: { value: FilesSortKey; label: string }[] = [
  { value: "manual", label: "Manual (saved layout)" },
  { value: "name", label: "Name" },
  { value: "kind", label: "Kind" },
  { value: "date", label: "Date" },
  { value: "size", label: "Size" },
];

const SORT_DIR_OPTIONS: { value: FilesSortDir; label: string }[] = [
  { value: "asc", label: "Ascending" },
  { value: "desc", label: "Descending" },
];

const FILTER_OPTIONS: { value: FilesSourceFilter; label: string }[] = [
  { value: "all", label: "All files" },
  { value: "generated", label: "Generated" },
  { value: "uploaded", label: "Uploaded" },
];

/**
 * Finder chrome rendered per view. Search / Sort / Filter all drive the store
 * that both views read, so they show in grid and list. Clean Up stays grid-only
 * (it persists canvas positions). "New folder" / "Add file" show
 * in both views: grid creates inside the current folder via the store-registered
 * actions ProjectCanvas wired up; list creates at the project root via
 * `listActions`. A write button is hidden when its handler isn't available
 * (viewer role).
 */
function FilesSearch({ className }: { className?: string }): ReactNode {
  const search = useFilesNavStore((s) => s.search);
  const setSearch = useFilesNavStore((s) => s.setSearch);
  return (
    <InputGroup className={cn("w-64", className)}>
      <InputGroupAddon className="phone:pl-3!">
        <Search className="size-3.5 text-muted-foreground" />
      </InputGroupAddon>
      <InputGroupInput
        className="phone:pl-2!"
        placeholder="Search"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        aria-label="Search files"
      />
      {search !== "" && (
        <InputGroupAddon align="inline-end">
          <InputGroupButton size="icon-xs" aria-label="Clear search" onClick={() => setSearch("")}>
            <X className="size-3.5" />
          </InputGroupButton>
        </InputGroupAddon>
      )}
    </InputGroup>
  );
}

function FilesToolbarActions({
  view,
  listActions,
  withFilter = true,
}: {
  view: FilesViewMode;
  listActions?: {
    newFolder: (parentFolderId: string | null) => void;
    addFile: (parentFolderId: string | null) => void;
  };
  /** A phone lifts Filter up beside the search field, so it drops out here. */
  withFilter?: boolean;
}): ReactNode {
  const actions = useFilesNavStore((s) => s.actions);
  const sortKey = useFilesNavStore((s) => s.sortKey);
  const setSortKey = useFilesNavStore((s) => s.setSortKey);
  const sortDir = useFilesNavStore((s) => s.sortDir);
  const setSortDir = useFilesNavStore((s) => s.setSortDir);
  const location = useFilesNavStore((s) => s.location);
  const currentFolderId = location?.realFolderId ?? null;
  const isVirtualLocation = (location?.virtualPath.length ?? 0) > 0;
  const isGrid = view === "grid";

  const newFolder = isVirtualLocation
    ? undefined
    : isGrid
      ? actions.createFolder
      : listActions
        ? () => listActions.newFolder(currentFolderId)
        : undefined;
  const addFile = isVirtualLocation
    ? undefined
    : isGrid
      ? actions.addFiles
      : listActions
        ? () => listActions.addFile(currentFolderId)
        : undefined;

  return (
    <div className="flex flex-wrap items-center justify-end gap-1.5 phone:flex-nowrap">
      {addFile && (
        <Button size="default" className="gap-1.5" onClick={() => addFile()}>
          <FilePlus className="size-3.5" />
          Add file
        </Button>
      )}
      {newFolder && (
        <Button variant="outline" size="default" className="gap-1.5" onClick={() => newFolder()}>
          <FolderPlus className="size-3.5" />
          New folder
        </Button>
      )}

      {(newFolder || addFile) && <div className="mx-0.5 h-5 w-px bg-border" aria-hidden />}

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" size="default" className="gap-1.5">
            <ArrowDownUp className="size-3.5" />
            Sort
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className={MOBILE_MENU_CONTENT_CLASS}>
          <DropdownMenuRadioGroup value={sortKey} onValueChange={(v) => setSortKey(v as FilesSortKey)}>
            {SORT_OPTIONS.map((opt) => (
              <DropdownMenuRadioItem key={opt.value} value={opt.value}>
                {opt.label}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
          <DropdownMenuSeparator />
          <DropdownMenuRadioGroup value={sortDir} onValueChange={(v) => setSortDir(v as FilesSortDir)}>
            {SORT_DIR_OPTIONS.map((opt) => (
              <DropdownMenuRadioItem key={opt.value} value={opt.value}>
                {opt.label}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>

      {withFilter && <FilesFilterMenu />}

      {isGrid && !isVirtualLocation && actions.cleanUp && (
        <Button variant="outline" size="default" className="gap-1.5" onClick={() => actions.cleanUp?.()}>
          <GridSortIcon className="size-3.5" />
          Clean Up
        </Button>
      )}
    </div>
  );
}

function FilesFilterMenu(): ReactNode {
  const sourceFilter = useFilesNavStore((s) => s.sourceFilter);
  const setSourceFilter = useFilesNavStore((s) => s.setSourceFilter);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="default" className="gap-1.5">
          <Filter className="size-3.5" />
          Filter
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className={MOBILE_MENU_CONTENT_CLASS}>
        <DropdownMenuRadioGroup value={sourceFilter} onValueChange={(v) => setSourceFilter(v as FilesSourceFilter)}>
          {FILTER_OPTIONS.map((opt) => (
            <DropdownMenuRadioItem key={opt.value} value={opt.value}>
              {opt.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function FilesViewSwitcher({
  view,
  onViewChange,
}: {
  view: FilesViewMode;
  onViewChange: (view: FilesViewMode) => void;
}): ReactNode {
  return (
    <ToggleGroup
      type="single"
      value={view}
      onValueChange={(v) => v && onViewChange(v as FilesViewMode)}
      variant="outline"
      spacing={0}
      aria-label="Files view"
    >
      <ToggleGroupItem value="grid" aria-label="Grid view" className="phone:size-11!">
        <LayoutGridIcon className="size-3.5" />
      </ToggleGroupItem>
      <ToggleGroupItem value="list" aria-label="List view" className="border-l-0! phone:size-11!">
        <Rows3Icon className="size-3.5" />
      </ToggleGroupItem>
    </ToggleGroup>
  );
}
