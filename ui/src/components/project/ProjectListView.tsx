import { ChevronRight } from "lucide-react";
import { type DragEvent, useEffect, useMemo, useRef, useState } from "react";
import type { ProjectFile } from "@/api/files";
import type { ProjectFolder } from "@/api/folders";
import { FolderMenu } from "@/components/canvas/FolderMenu";
import { FolderIcon, FolderOpenIcon, SparklesIcon, TrashIcon, UploadIcon } from "@/components/icons";
import {
  Badge,
  Button,
  Checkbox,
  ConfirmDialog,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { MOBILE_MENU_TRIGGER_CLASS } from "@/components/ui/mobile-menu";
import { useProjectFilesArchiveDownload } from "@/hooks/use-project-files-archive-download";
import { displayPaths } from "@/lib/display-paths";
import { buildFolderPathLabel } from "@/lib/folder-path";
import { formatRelativeDate } from "@/lib/relative-date";
import { TASK_DISPLAY_STATUS } from "@/lib/status";
import { buildShownTaskTitle } from "@/lib/task-title";
import { useFilesNavStore } from "@/stores/files-nav-store";
import { ProjectDesignMdBanner } from "./ProjectDesignMdBanner";
import { ProjectFileMenu, type ProjectFileMenuMultiSelection } from "./ProjectFileMenu";
import { ProjectFileThumbnailIcon } from "./ProjectFileThumbnail";
import {
  formatProjectFileBytes,
  formatProjectFileDateTime,
  formatProjectFileKind,
  projectFileGenerationDisplayTitle,
} from "./project-file-format";
import { type ProjectFileGenerationContext, ProjectFilePreviewModal } from "./project-file-preview-modal";
import { buildProjectFilesComparator, compareByNameAscending, compareProjectFiles } from "./project-files-comparator";
import { ProjectFilesDownloadButton } from "./project-files-download-button";
import { isCanonicalVideoComposition } from "./project-files-panel-data";
import {
  buildProjectListDeletePlan,
  executeProjectListDeletePlan,
  type ProjectListSelectableKind,
  parseProjectListSelectionKey,
  projectListSelectionKey,
  withoutProjectListSelectionKeys,
} from "./project-list-delete-plan";
import {
  buildProjectListTreeRows,
  buildProjectListVirtualFolderIds,
  canMoveFolder,
  canRenameProjectListFileName,
  type ProjectListPendingGeneration,
} from "./project-list-tree";
import { FILE_ROW_ID_ATTRIBUTE, useProjectImageGallery } from "./use-project-image-gallery";
import { VirtualProjectTable } from "./VirtualProjectTable";

export type { ProjectFileGenerationContext, ProjectFileGenerationRun } from "./project-file-preview-modal";

/**
 * macOS Finder-style list view: a clean, headerless row list (name + size +
 * kind + date-time) with inline folder disclosure and small type icons. Sorting
 * is driven by the toolbar Sort dropdown, not column headers. All mutations flow
 * through the ProjectPage-owned API/store handlers so canvas and list stay in sync.
 */

type SortColumn = "name" | "size" | "kind" | "date";
type SortDirection = "asc" | "desc";

export interface ProjectListViewProps {
  projectId: string;
  files: ProjectFile[];
  folders: ProjectFolder[];
  pendingGenerations: ProjectListPendingGeneration[];
  selectedFile: ProjectFile | null;
  selectedFileGeneration: ProjectFileGenerationContext | null;
  canEdit: boolean;
  /** Whether deleting is allowed, when that differs from `canEdit`.
   *
   *  A shared-workspace project accepts deletes while refusing renames and
   *  moves: a delete writes no path, so it cannot drift from the workspace the
   *  way a move does. Defaults to `canEdit`, so a caller that does not
   *  distinguish them keeps its current behavior. */
  canDelete?: boolean;
  /** False while either paginated files or folders are incomplete. Partial
   *  rows remain readable, but empty/search claims and mutations stay locked. */
  catalogReady?: boolean;
  catalogError?: string | null;
  onRetryCatalog?: () => void;
  onAddFile: (parentFolderId: string | null) => void;
  onAddFolder: (parentFolderId: string | null) => void;
  onOpenFile: (file: ProjectFile) => void;
  /** Opening any file, the image viewer included, cancels a pending folder navigation. */
  onNavigationIntent?: () => void;
  onOpenFullPreview?: (taskId: string, sessionId: string, filePath: string) => void;
  onOpenTimeline?: () => void;
  /** "Edit with AI" handoff for the standalone Files page (no live composer):
   *  create a chat in the project + navigate. Omitted in the agent split-view. */
  onEditWithAINavigate?: (projectId: string) => void;
  onOpenTask: (taskId: string) => void;
  onMoveFile: (fileId: string, newParentFolderId: string | null) => void | Promise<void>;
  onCopyFile?: (fileId: string, targetFolderId: string | null) => void | Promise<void>;
  onRenameFile: (fileId: string, newName: string) => void | Promise<void>;
  onDeleteFile: (fileId: string) => Promise<boolean>;
  onClosePreview: () => void;
  onRenameFolder: (folderId: string, newName: string) => void | Promise<void>;
  onDuplicateFolder: (folderId: string) => void | Promise<void>;
  onMoveFolder: (folderId: string, newParentFolderId: string | null) => void | Promise<void>;
  onDeleteFolder: (folderId: string) => void | boolean | Promise<void | boolean>;
  designMdBusy?: boolean;
  onCreateDesignMdFromScratch?: () => void;
  onCreateDesignMdFromUrl?: () => void;
  /** Live URL-import status surfaced through ProjectDesignMdBanner. */
  designMdCrawl?: {
    domain: string;
    status: "queued" | "running" | "done" | "failed" | "partial";
    error?: string | null;
  } | null;
  /** When set, that folder enters inline-rename mode on the next render. The
   *  parent should clear the value (via `onPendingEditFolderConsumed`) once
   *  consumed so re-triggering on the same id works. */
  pendingEditFolderId?: string | null;
  onPendingEditFolderConsumed?: () => void;
  /** Upload files dropped from the OS desktop. `parentFolderId` is the
   *  drop target — `null` means project root. */
  onUploadFiles?: (files: File[], parentFolderId: string | null) => void | Promise<void>;
}

export function ProjectListView({
  projectId,
  files,
  folders,
  pendingGenerations,
  selectedFile,
  selectedFileGeneration,
  canEdit,
  canDelete,
  catalogReady = true,
  catalogError = null,
  onRetryCatalog,
  onAddFile: _onAddFile,
  onAddFolder: _onAddFolder,
  onOpenFile,
  onNavigationIntent,
  onOpenFullPreview,
  onOpenTimeline,
  onEditWithAINavigate,
  onOpenTask,
  onMoveFile,
  onCopyFile,
  onRenameFile,
  onDeleteFile,
  onClosePreview,
  onRenameFolder,
  onDuplicateFolder,
  onMoveFolder,
  onDeleteFolder,
  designMdBusy = false,
  onCreateDesignMdFromScratch,
  onCreateDesignMdFromUrl,
  designMdCrawl = null,
  pendingEditFolderId,
  onPendingEditFolderConsumed,
  onUploadFiles,
}: ProjectListViewProps) {
  const search = useFilesNavStore((s) => s.search);
  const sortKey = useFilesNavStore((s) => s.sortKey);
  const sortDir = useFilesNavStore((s) => s.sortDir);
  const sourceFilter = useFilesNavStore((s) => s.sourceFilter);
  // Scope the list to the folder the user navigated into (mirrors the grid).
  // Double-clicking a folder row navigates deeper; the header breadcrumb walks
  // back out (§27 review).
  const storedLocation = useFilesNavStore((s) => s.location);
  const navigateToRealFolder = useFilesNavStore((s) => s.navigateToRealFolder);
  const navigateToVirtualPath = useFilesNavStore((s) => s.navigateToVirtualPath);
  const currentFolderId = storedLocation?.projectId === projectId ? storedLocation.realFolderId : null;
  const virtualPath = storedLocation?.projectId === projectId ? storedLocation.virtualPath : [];
  const canWriteToLocation = canEdit && virtualPath.length === 0;
  // Sort is driven entirely by the toolbar Sort dropdown (the list has no
  // column headers). The store's sortKey adds "manual" (grid-only, saved tile
  // positions); the list has no manual order, so it reads that key as the Date
  // column. The DIRECTION always comes from the store — the dropdown's
  // Ascending/Descending control has to mean something in every mode.
  const sortColumn: SortColumn = sortKey === "manual" ? "date" : sortKey;
  const sortDirection: SortDirection = sortDir;
  const [expandedFolderIds, setExpandedFolderIds] = useState<Set<string>>(() => new Set());
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);
  const [selectedItemKeys, setSelectedItemKeys] = useState<Set<string>>(() => new Set());
  const [bulkMoveTarget, setBulkMoveTarget] = useState("");
  const [bulkDeleteConfirmOpen, setBulkDeleteConfirmOpen] = useState(false);
  const [bulkDeleteBusy, setBulkDeleteBusy] = useState(false);
  const bulkDeleteBusyRef = useRef(false);
  const [editingFolderId, setEditingFolderId] = useState<string | null>(null);
  const [desktopDropActive, setDesktopDropActive] = useState(false);
  const [dragUploadCount, setDragUploadCount] = useState(0);
  const [dragUploadTargetLabel, setDragUploadTargetLabel] = useState("Project root");

  useEffect(() => {
    if (!pendingEditFolderId) return;
    setEditingFolderId(pendingEditFolderId);
    onPendingEditFolderConsumed?.();
  }, [pendingEditFolderId, onPendingEditFolderConsumed]);
  const rootRef = useRef<HTMLDivElement | null>(null);
  // Cmd/Ctrl+C buffer of selected file ids for Cmd/Ctrl+V paste into the
  // current folder (desktop copy/paste; the grid has its own equivalent).
  const copyBufferRef = useRef<string[]>([]);

  // Row order comes from `compareRowChildren` via the projection; this list only
  // feeds the "Move to…" destination picker, which stays name-ascending — a move
  // target list is a picker, not a view of the data.
  const sortedFolders = useMemo(() => [...folders].sort(compareByNameAscending), [folders]);
  const sourceFilteredFiles = useMemo(() => {
    if (sourceFilter === "all") return files;
    return files.filter((file) =>
      sourceFilter === "generated" ? file.kind === "generated_artifact" : file.kind !== "generated_artifact",
    );
  }, [files, sourceFilter]);
  const sortedFiles = useMemo(
    () => [...sourceFilteredFiles].sort(compareProjectFiles(sortColumn, sortDirection)),
    [sourceFilteredFiles, sortColumn, sortDirection],
  );
  // The tree projection hard-sorted every level by name, which silently
  // discarded whatever order it was handed — the reason the Sort dropdown
  // looked wired up but changed nothing in this view. Rows now order through
  // this comparator instead, at every depth.
  const compareRowChildren = useMemo(
    () => buildProjectFilesComparator(sortColumn, sortDirection),
    [sortColumn, sortDirection],
  );

  const sortedPendingGenerations = useMemo(
    () => [...pendingGenerations].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id)),
    [pendingGenerations],
  );

  const normalizedQuery = search.trim().toLowerCase();
  const rows = useMemo(
    () =>
      buildProjectListTreeRows(
        sortedFolders,
        sortedFiles,
        expandedFolderIds,
        sortedPendingGenerations,
        { projectId, realFolderId: currentFolderId, virtualPath },
        compareRowChildren,
      ),
    [
      expandedFolderIds,
      sortedFiles,
      sortedFolders,
      sortedPendingGenerations,
      currentFolderId,
      projectId,
      virtualPath,
      compareRowChildren,
    ],
  );
  const visibleRows = useMemo(() => {
    if (!normalizedQuery) return rows;
    return rows.filter((row) => {
      if (row.depth !== 0) return false;
      if (row.kind === "folder") return row.folder.name.toLowerCase().includes(normalizedQuery);
      if (row.kind === "virtual_folder") return row.name.toLowerCase().includes(normalizedQuery);
      if (row.kind === "pending_generation") return generationMatchesQuery(row.generation, normalizedQuery);
      if (row.kind === "file") {
        return (
          row.displayName.toLowerCase().includes(normalizedQuery) ||
          projectFileGenerationDisplayTitle(row.file).toLowerCase().includes(normalizedQuery)
        );
      }
      return false;
    });
  }, [normalizedQuery, rows]);
  const visibleFiles = useMemo(
    () => visibleRows.flatMap((row) => (row.kind === "file" ? [row.file] : [])),
    [visibleRows],
  );
  const imageGallery = useProjectImageGallery(visibleFiles, onOpenFile, onNavigationIntent);

  const isProjectEmpty =
    sortedFolders.length === 0 && sortedFiles.length === 0 && sortedPendingGenerations.length === 0;
  const hasProjectDesignMd = sortedFiles.some((file) => file.kind === "design_md");
  const designMdActions =
    onCreateDesignMdFromScratch && onCreateDesignMdFromUrl
      ? {
          onCreateFromScratch: onCreateDesignMdFromScratch,
          onCreateFromUrl: onCreateDesignMdFromUrl,
        }
      : null;
  const desktopDropFolder =
    desktopDropActive && dropTargetId && dropTargetId !== "root"
      ? (folders.find((folder) => folder.id === dropTargetId) ?? null)
      : null;
  const desktopDropTargetLabel =
    dragUploadCount > 0 ? dragUploadTargetLabel : (desktopDropFolder?.name ?? "Project root");
  const desktopDropTargetIsFolder =
    dragUploadCount > 0 ? dragUploadTargetLabel !== "Project root" : !!desktopDropFolder;
  const selectedCount = selectedItemKeys.size;
  // What "select all" acts on: every selectable row the list is showing right
  // now. A row hidden behind a search or inside a collapsed folder is not on
  // screen, so selecting it would hand the user a count they cannot see.
  const selectableRowKeys = useMemo(() => {
    const keys: string[] = [];
    for (const row of visibleRows) {
      if (row.kind === "folder") keys.push(projectListSelectionKey("folder", row.folder.id));
      else if (row.kind === "file") keys.push(projectListSelectionKey("file", row.file.id));
    }
    return keys;
  }, [visibleRows]);
  const allVisibleSelected =
    selectableRowKeys.length > 0 && selectableRowKeys.every((key) => selectedItemKeys.has(key));
  // Deleting can outlive editing: see the `canDelete` prop.
  const deleteAllowed = canDelete ?? canEdit;
  // Folder deletion moves the paths of everything inside it, so it stays tied to
  // `canEdit` even where deleting a file does not. Excluding folders from the
  // plan also keeps the files inside a selected folder individually deletable,
  // instead of folding them into a folder deletion that would be refused.
  const bulkDeletePlan = useMemo(
    () => buildProjectListDeletePlan({ folders, files, selectedItemKeys, canDeleteFolders: canEdit }),
    [canEdit, files, folders, selectedItemKeys],
  );
  const canBulkDelete = deleteAllowed && !bulkDeleteBusy && bulkDeletePlan.deleteCount > 0;
  // Selected files (in selection order is irrelevant) — when a file row's menu
  // is opened while several are selected, its actions hit the whole set.
  const selectedFiles = useMemo(() => {
    const ids = new Set<string>();
    for (const key of selectedItemKeys) {
      const item = parseProjectListSelectionKey(key);
      if (item?.kind === "file") ids.add(item.id);
    }
    return files.filter((f) => ids.has(f.id));
  }, [files, selectedItemKeys]);

  const archiveDownload = useProjectFilesArchiveDownload(projectId);

  const selectedFolderIds = useMemo(() => {
    const ids: string[] = [];
    for (const key of selectedItemKeys) {
      const item = parseProjectListSelectionKey(key);
      if (item?.kind === "folder") ids.push(item.id);
    }
    return ids;
  }, [selectedItemKeys]);

  // One bulk-action set over the WHOLE selection (files + folders), shared by
  // the file row menu AND the folder row menu so delete/duplicate/move act on
  // every selected row — not just the one whose `…` menu was opened (§27 fix).
  const bulkSelection = useMemo<ProjectFileMenuMultiSelection | null>(() => {
    if (selectedCount <= 1) return null;
    return {
      count: selectedCount,
      onDeleteAll: () => setBulkDeleteConfirmOpen(true),
      onDownloadAll: () =>
        archiveDownload.downloadSelection({ fileIds: selectedFiles.map((f) => f.id), folderIds: selectedFolderIds }),
      ...(selectedFiles.every((file) => canRenameProjectListFileName(file.name))
        ? {
            onDuplicateAll: () => {
              for (const f of selectedFiles) void onCopyFile?.(f.id, f.parentFolderId ?? null);
              for (const id of selectedFolderIds) void onDuplicateFolder(id);
            },
          }
        : {}),
      onMoveAll: (target) => {
        for (const f of selectedFiles) {
          if ((f.parentFolderId ?? null) !== (target ?? null)) void onMoveFile(f.id, target);
        }
        for (const id of selectedFolderIds) {
          if (canMoveFolder(folders, id, target)) void onMoveFolder(id, target);
        }
      },
    };
  }, [
    selectedCount,
    selectedFiles,
    selectedFolderIds,
    archiveDownload.downloadSelection,
    onCopyFile,
    onDuplicateFolder,
    onMoveFile,
    onMoveFolder,
    folders,
  ]);

  useEffect(() => {
    const existingFolderIds = new Set(folders.map((folder) => folder.id));
    for (const virtualFolderId of buildProjectListVirtualFolderIds(files)) existingFolderIds.add(virtualFolderId);
    const existingFileIds = new Set(files.map((file) => file.id));
    setExpandedFolderIds((current) => {
      let changed = false;
      const next = new Set<string>();
      for (const folderId of current) {
        if (existingFolderIds.has(folderId)) next.add(folderId);
        else changed = true;
      }
      return changed ? next : current;
    });
    setSelectedItemKeys((current) => {
      if (bulkDeleteBusy) return current;
      const next = new Set<string>();
      for (const key of current) {
        const item = parseProjectListSelectionKey(key);
        if (!item) continue;
        if (item.kind === "folder" && existingFolderIds.has(item.id)) next.add(key);
        if (item.kind === "file" && existingFileIds.has(item.id)) next.add(key);
      }
      return next.size === current.size ? current : next;
    });
  }, [files, folders, bulkDeleteBusy]);

  useEffect(() => {
    if (!canBulkDelete || bulkDeleteConfirmOpen) return;
    const onDocumentKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Delete" && event.key !== "Backspace") return;
      const root = rootRef.current;
      if (!root || !(event.target instanceof Node) || !root.contains(event.target)) return;
      if (isTextEditingTarget(event.target)) return;
      event.preventDefault();
      setBulkDeleteConfirmOpen(true);
    };
    document.addEventListener("keydown", onDocumentKeyDown);
    return () => document.removeEventListener("keydown", onDocumentKeyDown);
  }, [bulkDeleteConfirmOpen, canBulkDelete]);

  // Cmd/Ctrl+C → stash selected files; Cmd/Ctrl+V → copy them into the current
  // folder. Guarded so it only fires while the list is the visible surface
  // (offsetParent is null under a `hidden` ancestor) and not while typing.
  useEffect(() => {
    if (!canEdit || !onCopyFile) return;
    const listVisible = () => {
      const root = rootRef.current;
      return !!root && root.offsetParent !== null;
    };
    const onCopy = (event: ClipboardEvent) => {
      if (!listVisible() || isTextEditingTarget(event.target)) return;
      const ids: string[] = [];
      for (const key of selectedItemKeys) {
        const item = parseProjectListSelectionKey(key);
        if (item?.kind === "file") ids.push(item.id);
      }
      if (ids.length === 0) return;
      event.preventDefault();
      copyBufferRef.current = ids;
    };
    const onPaste = (event: ClipboardEvent) => {
      if (!canWriteToLocation) return;
      if (!listVisible() || isTextEditingTarget(event.target)) return;
      if (copyBufferRef.current.length === 0) return;
      event.preventDefault();
      for (const id of copyBufferRef.current) void onCopyFile(id, currentFolderId);
    };
    document.addEventListener("copy", onCopy);
    document.addEventListener("paste", onPaste);
    return () => {
      document.removeEventListener("copy", onCopy);
      document.removeEventListener("paste", onPaste);
    };
  }, [canEdit, canWriteToLocation, onCopyFile, selectedItemKeys, currentFolderId]);

  const toggleFolder = (folderId: string) => {
    setExpandedFolderIds((current) => {
      const next = new Set(current);
      if (next.has(folderId)) next.delete(folderId);
      else next.add(folderId);
      return next;
    });
  };

  const uploadDesktopFiles = (incoming: File[], parentFolderId: string | null) => {
    if (!onUploadFiles || incoming.length === 0) return;
    setDragUploadTargetLabel(folders.find((folder) => folder.id === parentFolderId)?.name ?? "Project root");
    setDragUploadCount((count) => count + incoming.length);
    void Promise.resolve(onUploadFiles(incoming, parentFolderId)).finally(() => {
      setDragUploadCount((count) => Math.max(0, count - incoming.length));
    });
  };

  const handleDesktopDragOver = (event: DragEvent) => {
    if (!hasDesktopFiles(event)) return false;
    event.preventDefault();
    if (!canWriteToLocation || !onUploadFiles) {
      event.dataTransfer.dropEffect = "none";
      return false;
    }
    event.dataTransfer.dropEffect = "copy";
    setDesktopDropActive(true);
    return true;
  };

  const handleDesktopDrop = (event: DragEvent, parentFolderId: string | null) => {
    if (!hasDesktopFiles(event)) return false;
    event.preventDefault();
    event.stopPropagation();
    setDesktopDropActive(false);
    setDropTargetId(null);
    if (!canWriteToLocation || !onUploadFiles) return true;
    const desktopFiles = readDesktopFiles(event);
    if (desktopFiles.length > 0) {
      if (parentFolderId) setExpandedFolderIds((current) => new Set(current).add(parentFolderId));
      uploadDesktopFiles(desktopFiles, parentFolderId);
    }
    return true;
  };

  const setFolderDragTarget = (folderId: string | null, dragKind?: "desktop" | "internal") => {
    setDropTargetId(folderId);
    if (dragKind === "desktop") setDesktopDropActive(folderId !== null);
    else if (folderId === null) setDesktopDropActive(false);
  };

  const handleDropIntoFolder = (event: DragEvent, targetFolderId: string | null) => {
    if (!canWriteToLocation) return;
    if (handleDesktopDrop(event, targetFolderId)) return;
    event.preventDefault();
    event.stopPropagation();
    setDropTargetId(null);
    const item = readDragItem(event);
    if (!item) return;
    if (item.kind === "folder" && canMoveFolder(folders, item.id, targetFolderId)) {
      if (targetFolderId) setExpandedFolderIds((current) => new Set(current).add(targetFolderId));
      void onMoveFolder(item.id, targetFolderId);
    }
    if (item.kind === "file") {
      const file = files.find((candidate) => candidate.id === item.id);
      if (file && (file.parentFolderId ?? null) !== (targetFolderId ?? null)) {
        if (targetFolderId) setExpandedFolderIds((current) => new Set(current).add(targetFolderId));
        void onMoveFile(item.id, targetFolderId);
      }
    }
  };

  const setItemSelected = (kind: ProjectListSelectableKind, id: string, selected: boolean) => {
    setSelectedItemKeys((current) => {
      const next = new Set(current);
      const key = projectListSelectionKey(kind, id);
      if (selected) next.add(key);
      else next.delete(key);
      return next;
    });
  };

  const handleBulkMove = async () => {
    if (!canEdit || !bulkMoveTarget || selectedItemKeys.size === 0) return;
    const targetFolderId = bulkMoveTarget === PROJECT_LIST_ROOT_TARGET ? null : bulkMoveTarget;
    for (const key of selectedItemKeys) {
      const item = parseProjectListSelectionKey(key);
      if (!item) continue;
      if (item.kind === "folder" && canMoveFolder(folders, item.id, targetFolderId)) {
        await onMoveFolder(item.id, targetFolderId);
      }
      if (item.kind === "file") {
        const file = files.find((candidate) => candidate.id === item.id);
        if (file && (file.parentFolderId ?? null) !== (targetFolderId ?? null)) {
          await onMoveFile(item.id, targetFolderId);
        }
      }
    }
    setSelectedItemKeys(new Set());
    setBulkMoveTarget("");
  };

  const handleBulkDelete = async () => {
    if (!canBulkDelete || bulkDeleteBusyRef.current) return;
    bulkDeleteBusyRef.current = true;
    setBulkDeleteBusy(true);
    setBulkDeleteConfirmOpen(false);
    try {
      const removedKeys = await executeProjectListDeletePlan(bulkDeletePlan, onDeleteFile, onDeleteFolder);
      setSelectedItemKeys((current) => withoutProjectListSelectionKeys(current, removedKeys));
      setBulkMoveTarget("");
    } finally {
      bulkDeleteBusyRef.current = false;
      setBulkDeleteBusy(false);
    }
  };

  /** Two-state on purpose: the shared Checkbox draws a tick for every checked
   *  state, so an "indeterminate" box would claim a full selection it does not
   *  have. The count beside it carries the partial case instead. */
  const handleSelectAllVisible = (selectAll: boolean) => {
    setSelectedItemKeys((current) => {
      const next = new Set(current);
      for (const key of selectableRowKeys) {
        if (selectAll) next.add(key);
        else next.delete(key);
      }
      return next;
    });
  };

  /**
   * The list's column header, and the bulk-action bar, in one row.
   *
   * It lives inside the table so its cells share the row columns: select-all
   * sits directly above the boxes it controls, and MODIFIED over the dates. A
   * bar outside the table could only line those up by hardcoding widths.
   *
   * Both states are pinned to the same height, because a row that changes
   * height when a checkbox is ticked is the bug this row exists to prevent —
   * the list used to move down under the pointer mid-selection.
   */
  const selectionHeader = (
    <TableHeader className="sticky top-0 z-10 bg-background">
      {selectedCount > 0 ? (
        <TableRow className={HEADER_ROW_CLASSNAME}>
          <TableHead colSpan={4} className={cn("py-0 phone:py-2", GUTTER_LEFT)}>
            <div className="flex flex-wrap items-center gap-1.5 phone:gap-2 phone:[&_button]:h-11! phone:[&_button]:px-3! phone:[&_button]:text-sm!">
              <span className="px-1 text-xs font-medium text-foreground phone:text-sm">
                {selectedCount} {selectedCount === 1 ? "item" : "items"} selected
              </span>
              <Select value={bulkMoveTarget} onValueChange={setBulkMoveTarget} disabled={!canEdit}>
                <SelectTrigger size="sm" className="w-40" aria-label="Select destination folder">
                  <SelectValue placeholder="Move to…" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={PROJECT_LIST_ROOT_TARGET}>Project root</SelectItem>
                  {sortedFolders.map((folder) => (
                    <SelectItem key={folder.id} value={folder.id}>
                      {buildFolderPathLabel(folder, folders)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button variant="outline" size="sm" disabled={!canEdit || !bulkMoveTarget} onClick={handleBulkMove}>
                Move
              </Button>
              <ProjectFilesDownloadButton
                isPreparing={archiveDownload.isPreparing}
                onDownload={() =>
                  archiveDownload.downloadSelection({
                    fileIds: selectedFiles.map((f) => f.id),
                    folderIds: selectedFolderIds,
                  })
                }
              />
              <Button
                variant="outline"
                size="sm"
                className="gap-1.5 text-destructive hover:text-destructive"
                disabled={!canBulkDelete}
                onClick={() => setBulkDeleteConfirmOpen(true)}
              >
                <TrashIcon className="size-3.5" />
                {bulkDeleteBusy ? "Deleting…" : "Delete"}
              </Button>
              <Button variant="ghost" size="sm" className="ml-auto" onClick={() => setSelectedItemKeys(new Set())}>
                Clear
              </Button>
            </div>
          </TableHead>
          <TableHead className={SELECT_CELL_CLASSNAME}>
            <Checkbox
              checked={allVisibleSelected}
              onCheckedChange={(next) => handleSelectAllVisible(next === true)}
              aria-label={allVisibleSelected ? "Clear selection" : "Select all items"}
              className={CHECKBOX_CLASSNAME}
            />
          </TableHead>
          <TableHead className={GUTTER_RIGHT} />
        </TableRow>
      ) : (
        <TableRow className={HEADER_ROW_CLASSNAME}>
          <TableHead
            className={cn(
              "w-full max-w-0 text-xs font-normal! tracking-wide text-muted-foreground! uppercase",
              GUTTER_LEFT,
            )}
          >
            Name
          </TableHead>
          <TableHead className={DESKTOP_COLUMN_CLASSNAME} />
          <TableHead className={DESKTOP_COLUMN_CLASSNAME} />
          <TableHead
            className={cn(
              "text-right! text-xs font-normal! tracking-wide text-muted-foreground! uppercase",
              DESKTOP_COLUMN_CLASSNAME,
            )}
          >
            Modified
          </TableHead>
          <TableHead className={SELECT_CELL_CLASSNAME}>
            <Checkbox
              checked={allVisibleSelected}
              onCheckedChange={(next) => handleSelectAllVisible(next === true)}
              disabled={selectableRowKeys.length === 0}
              aria-label="Select all items"
              className={CHECKBOX_CLASSNAME}
            />
          </TableHead>
          <TableHead className={GUTTER_RIGHT} />
        </TableRow>
      )}
    </TableHeader>
  );

  // The virtual table owns vertical navigation across unmounted rows.
  // Horizontal arrows keep the existing folder disclosure behavior.
  const handleListKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    const folderId = (document.activeElement as HTMLElement | null)?.dataset.folderId;
    if (!folderId) return;
    event.preventDefault();
    setExpandedFolderIds((current) => {
      const next = new Set(current);
      if (event.key === "ArrowRight") next.add(folderId);
      else next.delete(folderId);
      return next;
    });
  };

  return (
    <div
      ref={rootRef}
      className="relative flex h-full min-h-0 w-full flex-col overflow-hidden"
      onKeyDown={handleListKeyDown}
      onDragEnter={(event) => {
        if (handleDesktopDragOver(event)) setDropTargetId("root");
      }}
      onDragOver={(event) => {
        if (handleDesktopDragOver(event)) setDropTargetId("root");
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setDesktopDropActive(false);
          setDropTargetId(null);
        }
      }}
      onDrop={(event) => {
        if (handleDesktopDrop(event, currentFolderId)) return;
      }}
    >
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden px-4 pb-4 sm:px-6">
        {/* Only the failure gets a banner here.
         *
         * While loading, this strip sat above the table and pushed the whole
         * list down, then vanished. On a small project the catalog settles in
         * well under a second, so what the user saw was not progress but the
         * list jumping. A status that is gone before it can be read costs
         * layout stability and returns nothing — the rows arriving are the
         * progress. The empty-state text below still says "Loading…" when there
         * is nothing to show yet, because there it displaces nothing.
         *
         * A failure is different: it stays, it explains why the list is short,
         * and it carries the retry. */}
        {catalogError && (
          <div
            role="alert"
            className="flex items-center justify-between gap-3 rounded-sm border border-border bg-muted/40 px-3 py-2 text-sm text-muted-foreground"
          >
            <span>Couldn't finish loading project contents. Showing what did load.</span>
            {onRetryCatalog && (
              <Button variant="outline" size="sm" onClick={onRetryCatalog}>
                Retry
              </Button>
            )}
          </div>
        )}
        {(!hasProjectDesignMd || designMdCrawl?.status === "queued" || designMdCrawl?.status === "running") &&
          designMdActions && (
            <ProjectDesignMdBanner
              canEdit={canEdit}
              busy={designMdBusy}
              crawl={designMdCrawl}
              onCreateFromScratch={designMdActions.onCreateFromScratch}
              onCreateFromUrl={designMdActions.onCreateFromUrl}
            />
          )}

        <section
          aria-label="Project files"
          className={cn("relative -mx-4 min-h-0 flex-1 sm:-mx-6", dropTargetId === "root" && "bg-muted/40")}
          onDragOver={(event) => {
            if (!canWriteToLocation) return;
            if (handleDesktopDragOver(event)) {
              setDropTargetId("root");
              return;
            }
            if (!hasProjectListDragItem(event)) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = "move";
            setDropTargetId("root");
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
              setDropTargetId(null);
              setDesktopDropActive(false);
            }
          }}
          onDrop={(event) => {
            if (handleDesktopDrop(event, currentFolderId)) return;
            handleDropIntoFolder(event, currentFolderId);
          }}
        >
          {(desktopDropActive || dragUploadCount > 0) && (
            <div className="pointer-events-none absolute left-1/2 top-3 z-20 w-full max-w-sm -translate-x-1/2 px-3">
              <div className="flex min-w-0 items-center gap-3 rounded-sm border border-foreground/20 bg-card px-4 py-3 text-left shadow-soft">
                <span className="flex size-9 shrink-0 items-center justify-center rounded-full border border-border bg-muted text-foreground">
                  <UploadIcon className="size-5" />
                </span>
                <span className="min-w-0">
                  <span className="block truncate text-sm font-semibold text-foreground">
                    {dragUploadCount > 0
                      ? `Uploading ${dragUploadCount} file${dragUploadCount === 1 ? "" : "s"} to ${desktopDropTargetLabel}`
                      : `Drop into ${desktopDropTargetLabel}`}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {desktopDropTargetIsFolder ? "Folder target selected" : "Project root target selected"}
                  </span>
                </span>
              </div>
            </div>
          )}

          {isProjectEmpty && !bulkDeleteBusy ? (
            <p className="px-4 py-10 text-center text-sm text-muted-foreground">
              {catalogReady
                ? "No files yet."
                : catalogError
                  ? "No complete project contents available."
                  : "Loading project contents…"}
            </p>
          ) : visibleRows.length === 0 && !bulkDeleteBusy ? (
            <p className="px-4 py-10 text-center text-sm text-muted-foreground">
              {catalogReady
                ? "No items match."
                : catalogError
                  ? "Search is limited to the files shown so far."
                  : "Loading more project contents before finishing this search…"}
            </p>
          ) : (
            <VirtualProjectTable
              key={JSON.stringify([
                projectId,
                currentFolderId,
                virtualPath,
                sortColumn,
                sortDirection,
                normalizedQuery,
                sourceFilter,
              ])}
              rows={visibleRows}
              header={selectionHeader}
              renderRow={(row) => {
                if (row.kind === "folder") {
                  return (
                    <FolderTableRow
                      key={`folder:${row.folder.id}`}
                      folder={row.folder}
                      folders={folders}
                      depth={row.depth}
                      expanded={row.expanded}
                      canEdit={canEdit}
                      dropTargetId={dropTargetId}
                      onToggle={() => toggleFolder(row.folder.id)}
                      onNavigate={() => navigateToRealFolder(projectId, row.folder.id)}
                      selected={selectedItemKeys.has(projectListSelectionKey("folder", row.folder.id))}
                      onSelectedChange={(selected) => setItemSelected("folder", row.folder.id, selected)}
                      onDropIntoFolder={handleDropIntoFolder}
                      onDragTargetChange={setFolderDragTarget}
                      onRenameFolder={onRenameFolder}
                      onDuplicateFolder={onDuplicateFolder}
                      onMoveFolder={onMoveFolder}
                      onDeleteFolder={onDeleteFolder}
                      bulkSelection={bulkSelection}
                      editing={editingFolderId === row.folder.id}
                      onStartEdit={() => setEditingFolderId(row.folder.id)}
                      onEndEdit={() => setEditingFolderId(null)}
                    />
                  );
                }
                if (row.kind === "virtual_folder") {
                  return (
                    <VirtualFolderTableRow
                      key={row.id}
                      id={row.id}
                      name={row.name}
                      depth={row.depth}
                      expanded={row.expanded}
                      onToggle={() => toggleFolder(row.id)}
                      onNavigate={() =>
                        navigateToVirtualPath(projectId, row.location.realFolderId, row.location.virtualPath)
                      }
                    />
                  );
                }
                if (row.kind === "empty") {
                  return <EmptyFolderRow key={`empty:${row.folderId}`} depth={row.depth} />;
                }
                if (row.kind === "pending_generation") {
                  return (
                    <PendingGenerationTableRow
                      key={`pending:${row.generation.id}`}
                      generation={row.generation}
                      depth={row.depth}
                    />
                  );
                }
                return (
                  <FileTableRow
                    key={`file:${row.file.id}`}
                    file={row.file}
                    displayName={row.displayName}
                    depth={row.depth}
                    canEdit={canEdit}
                    selected={selectedFile?.id === row.file.id}
                    selectionChecked={selectedItemKeys.has(projectListSelectionKey("file", row.file.id))}
                    onSelectionChange={(selected) => setItemSelected("file", row.file.id, selected)}
                    onOpenFile={imageGallery.openFile}
                    folders={folders}
                    canDelete={deleteAllowed}
                    bulkSelection={bulkSelection}
                    onRenameFile={onRenameFile}
                    onMoveFile={onMoveFile}
                    {...(onCopyFile ? { onCopyFile } : {})}
                    onDeleteFile={onDeleteFile}
                  />
                );
              }}
            />
          )}
        </section>
      </div>

      {imageGallery.viewer}
      <ProjectFilePreviewModal
        file={selectedFile}
        files={files}
        generation={selectedFileGeneration}
        canEdit={canEdit}
        onClose={onClosePreview}
        onOpenTask={onOpenTask}
        {...(onOpenFullPreview ? { onOpenFullPreview } : {})}
        {...(onOpenTimeline && isCanonicalVideoComposition(selectedFile, folders) ? { onOpenTimeline } : {})}
        {...(onEditWithAINavigate ? { onEditWithAINavigate } : {})}
        onDelete={(file) => void onDeleteFile(file.id)}
      />
      <ConfirmDialog
        open={bulkDeleteConfirmOpen}
        onOpenChange={setBulkDeleteConfirmOpen}
        title={`Delete ${bulkDeletePlan.selectedCount} selected item${bulkDeletePlan.selectedCount === 1 ? "" : "s"}?`}
        description={
          bulkDeletePlan.folderIds.length === 0
            ? "Deleted files remain recoverable. Each file is handled separately, so failures won't hide successful deletions."
            : bulkDeletePlan.selectedCount === bulkDeletePlan.deleteCount
              ? "Deleted files remain recoverable. Folders and their contents cannot be restored with Undo."
              : "Deleted files remain recoverable. Nested items deleted with a folder cannot be restored with Undo."
        }
        confirmLabel="Delete selected"
        destructive
        onConfirm={() => void handleBulkDelete()}
      />
    </div>
  );
}

function VirtualFolderTableRow({
  id,
  name,
  depth,
  expanded,
  onToggle,
  onNavigate,
}: {
  id: string;
  name: string;
  depth: number;
  expanded: boolean;
  onToggle: () => void;
  onNavigate: () => void;
}) {
  return (
    <TableRow className={ROW_CLASSNAME} onDoubleClick={onNavigate}>
      <TableCell className={cn("w-full max-w-0", ROW_GUTTER_LEFT)}>
        <span className="flex min-w-0 items-center gap-1 phone:gap-2" style={nameIndentStyle(depth)}>
          <button
            type="button"
            onClick={onToggle}
            data-list-row="true"
            data-folder-id={id}
            aria-label={expanded ? `Collapse ${name}` : `Expand ${name}`}
            className={CHEVRON_BUTTON_CLASSNAME}
          >
            <ChevronRight className={cn("size-3.5 transition-transform phone:size-4", expanded && "rotate-90")} />
          </button>
          <span className={ICON_TILE_CLASSNAME}>
            {expanded ? (
              <FolderOpenIcon className={ROW_ICON_CLASSNAME} />
            ) : (
              <FolderIcon className={ROW_ICON_CLASSNAME} />
            )}
          </span>
          <button
            type="button"
            className={cn(NAME_CLASSNAME, "phone:min-w-0 phone:text-left")}
            aria-label={`Open folder ${name}`}
            onDoubleClick={(event) => {
              event.stopPropagation();
              onNavigate();
            }}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              event.preventDefault();
              onNavigate();
            }}
          >
            {name}
          </button>
        </span>
      </TableCell>
      <TableCell className={cn("text-right text-xs text-muted-foreground", DESKTOP_COLUMN_CLASSNAME)}>—</TableCell>
      <TableCell className={cn("text-xs text-muted-foreground", DESKTOP_COLUMN_CLASSNAME)}>Folder</TableCell>
      <TableCell className={cn("text-right text-xs text-muted-foreground", DESKTOP_COLUMN_CLASSNAME)}>—</TableCell>
      <TableCell className={SELECT_CELL_CLASSNAME} />
      <TableCell className={GUTTER_RIGHT} />
    </TableRow>
  );
}

const ROW_CLASSNAME = "group h-[34px] transition-colors hover:bg-muted/60 phone:h-16";
/**
 * A phone has no room for Size, Kind and Modified columns: they squeezed the
 * name to nothing. There each row folds them into a meta line under the name.
 */
const DESKTOP_COLUMN_CLASSNAME = "phone:hidden";
/** A 20px box whose hit area reaches 44px on a phone. */
const CHECKBOX_CLASSNAME =
  "relative size-4 phone:size-5 phone:after:absolute phone:after:-inset-3 phone:after:content-['']";
/** Desktop keeps the bare icon; a phone sets it in a 40px tile. */
const ICON_TILE_CLASSNAME =
  "contents phone:flex phone:size-10 phone:shrink-0 phone:items-center phone:justify-center phone:rounded-md phone:bg-muted";
const ROW_ICON_CLASSNAME = "size-4 shrink-0 text-muted-foreground phone:size-5";
const ROW_MENU_TRIGGER_CLASSNAME = cn(MOBILE_MENU_TRIGGER_CLASS, "phone:[&_svg]:size-4.5");
const NAME_STACK_CLASSNAME = "contents phone:flex phone:min-w-0 phone:flex-col phone:gap-0.5";
const NAME_CLASSNAME = "truncate font-medium text-foreground phone:text-base";
const META_CLASSNAME = "hidden truncate text-sm text-muted-foreground phone:block";
/** The disclosure chevron stays 16px to the eye and 44px to a thumb (40px on a tablet's denser rows). */
const CHEVRON_BUTTON_CLASSNAME =
  "relative inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground phone:size-6 phone:after:absolute phone:after:-inset-2.5 phone:after:content-[''] not-phone:pointer-coarse:after:absolute not-phone:pointer-coarse:after:-inset-3 not-phone:pointer-coarse:after:content-['']";
/** The leading checkbox column. Every row kind renders it — empty where the row
 *  cannot be selected — so the header's select-all sits directly above the boxes
 *  it controls. One constant, because the header and four row kinds have to
 *  agree on the width or the column stops lining up. */
/**
 * The list's horizontal gutter. The table cancels the wrapper's padding so the
 * header band runs edge to edge, then puts the gutter back on the first and
 * last cell of every row — content keeps its inset, the background does not.
 *
 * Important, because `cn-table-cell` / `cn-table-head` (mira.css) set their own
 * `px-2` and win on source order against a plain utility. Measured: without the
 * `!` the computed padding stayed 8px and the gutter did nothing at all. Same
 * trailing-`!` escape the Files toolbar already uses.
 */
const GUTTER_LEFT = "pl-3!";
const GUTTER_RIGHT = "pr-3!";
/**
 * Rows are indented past that line; the header is not.
 *
 * A column header labels its column, not the text inside it, so NAME stays on
 * the search field's vertical while the names themselves get room to breathe.
 * Aligning NAME to the names instead would have nothing stable to aim at: a
 * folder row carries a chevron, a generated file a different icon, and a nested
 * row indents by depth, so the "content edge" moves the moment a folder opens.
 * A phone has no width to spare, so there rows share the header's gutter.
 */
const ROW_GUTTER_LEFT = "pl-6! phone:pl-3!";
const SELECT_CELL_CLASSNAME = "w-10 pr-0";
/**
 * One height for both header states. A header that grew when a box was ticked
 * would push the list down — the exact failure this row exists to prevent.
 *
 * The tint is also what neutralises hover. `.cn-table-row:hover` (mira.css)
 * paints `bg-muted/50` and beats any `hover:` utility on source order, so a
 * header carrying that same colour at rest simply has nothing to change to —
 * cheaper and more durable than fighting the cascade, and it is the fill the
 * design calls for anyway.
 */
const HEADER_ROW_CLASSNAME = "border-b border-border bg-muted/50 [&>th]:h-10";

function PendingGenerationTableRow({ generation, depth }: { generation: ProjectListPendingGeneration; depth: number }) {
  const title = buildShownTaskTitle(generation);
  return (
    <TableRow aria-disabled="true" className={cn(ROW_CLASSNAME, "text-muted-foreground")}>
      <TableCell className={cn("w-full max-w-0", ROW_GUTTER_LEFT)}>
        <span className="flex min-w-0 items-center gap-2 phone:gap-3" style={nameIndentStyle(depth)}>
          <span className="inline-flex size-4 shrink-0 items-center justify-center phone:size-10 phone:rounded-md phone:bg-muted">
            <SparklesIcon className={ROW_ICON_CLASSNAME} />
          </span>
          <span className={NAME_STACK_CLASSNAME}>
            <span className="truncate text-foreground phone:text-base">{title}</span>
            <span className={META_CLASSNAME}>
              {pendingGenerationStatusLabel(generation.status)} · {formatRelativeDate(generation.updatedAt)}
            </span>
          </span>
        </span>
      </TableCell>
      <TableCell className={cn("text-right text-xs text-muted-foreground", DESKTOP_COLUMN_CLASSNAME)}>—</TableCell>
      <TableCell className={cn("text-xs text-muted-foreground", DESKTOP_COLUMN_CLASSNAME)}>
        {pendingGenerationStatusLabel(generation.status)}
      </TableCell>
      <TableCell className={cn("text-right text-xs tabular-nums text-muted-foreground", DESKTOP_COLUMN_CLASSNAME)}>
        {formatProjectFileDateTime(generation.updatedAt)}
      </TableCell>
      <TableCell className={SELECT_CELL_CLASSNAME} />
      <TableCell className={GUTTER_RIGHT} />
    </TableRow>
  );
}

interface FolderTableRowProps {
  folder: ProjectFolder;
  folders: ProjectFolder[];
  depth: number;
  expanded: boolean;
  canEdit: boolean;
  selected: boolean;
  dropTargetId: string | null;
  onToggle: () => void;
  onNavigate: () => void;
  onSelectedChange: (selected: boolean) => void;
  onDropIntoFolder: (event: DragEvent, targetFolderId: string | null) => void;
  onDragTargetChange: (folderId: string | null, dragKind?: "desktop" | "internal") => void;
  onRenameFolder: (folderId: string, newName: string) => void | Promise<void>;
  onDuplicateFolder: (folderId: string) => void | Promise<void>;
  onMoveFolder: (folderId: string, newParentFolderId: string | null) => void | Promise<void>;
  onDeleteFolder: (folderId: string) => void | boolean | Promise<void | boolean>;
  /** Unified bulk actions over the whole selection (files + folders). Non-null
   *  only when 2+ rows are selected; shown in any selected row's `…` menu. */
  bulkSelection: ProjectFileMenuMultiSelection | null;
  editing: boolean;
  onStartEdit: () => void;
  onEndEdit: () => void;
}

function FolderTableRow({
  folder,
  folders,
  depth,
  expanded,
  canEdit,
  selected,
  dropTargetId,
  onToggle,
  onNavigate,
  onSelectedChange,
  onDropIntoFolder,
  onDragTargetChange,
  onRenameFolder,
  onDuplicateFolder,
  onMoveFolder,
  onDeleteFolder,
  bulkSelection,
  editing,
  onStartEdit,
  onEndEdit,
}: FolderTableRowProps) {
  const inMultiSelection = selected && !!bulkSelection;
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [draftName, setDraftName] = useState(folder.name);

  useEffect(() => {
    if (!editing) return;
    setDraftName(folder.name);
    const id = window.requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      el.select();
    });
    return () => window.cancelAnimationFrame(id);
  }, [editing, folder.name]);

  const commit = () => {
    const trimmed = draftName.trim();
    if (trimmed && trimmed !== folder.name) void onRenameFolder(folder.id, trimmed);
    onEndEdit();
  };

  const cancel = () => {
    setDraftName(folder.name);
    onEndEdit();
  };

  return (
    <TableRow
      draggable={canEdit && !editing}
      onDoubleClick={() => {
        if (!editing) onNavigate();
      }}
      onDragStart={(event) => {
        if (!canEdit || editing) return;
        writeDragItem(event, { kind: "folder", id: folder.id });
      }}
      onDragOver={(event) => {
        if (!canEdit) return;
        const isInternal = hasProjectListDragItem(event);
        const isDesktop = hasDesktopFiles(event);
        if (!isInternal && !isDesktop) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = isInternal ? "move" : "copy";
        onDragTargetChange(folder.id, isDesktop ? "desktop" : "internal");
      }}
      onDragLeave={() => onDragTargetChange(null)}
      onDrop={(event) => onDropIntoFolder(event, folder.id)}
      className={cn(
        ROW_CLASSNAME,
        selected && "bg-muted/60",
        dropTargetId === folder.id && "bg-muted ring-1 ring-inset ring-ring",
      )}
    >
      <TableCell className={cn("w-full max-w-0", ROW_GUTTER_LEFT)}>
        <span className="flex min-w-0 items-center gap-1 phone:gap-2" style={nameIndentStyle(depth)}>
          <button
            type="button"
            onClick={onToggle}
            data-list-row="true"
            data-folder-id={folder.id}
            aria-label={expanded ? `Collapse ${folder.name}` : `Expand ${folder.name}`}
            className={CHEVRON_BUTTON_CLASSNAME}
          >
            <ChevronRight className={cn("size-3.5 transition-transform phone:size-4", expanded && "rotate-90")} />
          </button>
          <span className={ICON_TILE_CLASSNAME}>
            {expanded ? (
              <FolderOpenIcon className={ROW_ICON_CLASSNAME} />
            ) : (
              <FolderIcon className={ROW_ICON_CLASSNAME} />
            )}
          </span>
          {editing ? (
            <input
              ref={inputRef}
              value={draftName}
              onChange={(event) => setDraftName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  commit();
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  cancel();
                }
              }}
              onBlur={commit}
              aria-label={`Rename folder ${folder.name}`}
              className="min-w-0 flex-1 rounded-sm border border-border-accent bg-muted px-1 py-0 text-xs font-medium text-foreground outline-none focus:border-foreground phone:h-9 phone:px-2 phone:text-base"
            />
          ) : (
            <span className={NAME_STACK_CLASSNAME}>
              <span className={NAME_CLASSNAME}>{folder.name}</span>
              <span className={META_CLASSNAME}>Folder · {formatRelativeDate(folder.createdAt)}</span>
            </span>
          )}
        </span>
      </TableCell>
      <TableCell className={cn("text-right text-xs text-muted-foreground", DESKTOP_COLUMN_CLASSNAME)}>—</TableCell>
      <TableCell className={cn("text-xs text-muted-foreground", DESKTOP_COLUMN_CLASSNAME)}>Folder</TableCell>
      <TableCell className={cn("text-right text-xs tabular-nums text-muted-foreground", DESKTOP_COLUMN_CLASSNAME)}>
        {formatProjectFileDateTime(folder.createdAt)}
      </TableCell>
      <TableCell className={SELECT_CELL_CLASSNAME}>
        <ProjectListSelectionCheckbox
          checked={selected}
          onChange={onSelectedChange}
          ariaLabel={`Select folder ${folder.name}`}
        />
      </TableCell>
      <TableCell className={GUTTER_RIGHT}>
        <div className="flex items-center justify-end gap-0.5">
          {canEdit && (
            <FolderMenu
              folderId={folder.id}
              folderName={folder.name}
              triggerClassName={ROW_MENU_TRIGGER_CLASSNAME}
              projectFolders={folders}
              currentParentFolderId={folder.parentFolderId}
              onRename={onStartEdit}
              onDuplicate={() => onDuplicateFolder(folder.id)}
              onMove={(next) => onMoveFolder(folder.id, next)}
              onDelete={() => onDeleteFolder(folder.id)}
              {...(inMultiSelection && bulkSelection ? { multiSelection: bulkSelection } : {})}
            />
          )}
        </div>
      </TableCell>
    </TableRow>
  );
}

interface FileTableRowProps {
  file: ProjectFile;
  displayName: string;
  depth: number;
  canEdit: boolean;
  selected: boolean;
  selectionChecked: boolean;
  onSelectionChange: (selected: boolean) => void;
  onOpenFile: (file: ProjectFile) => void;
  folders: ProjectFolder[];
  /** Deleting, when allowed where editing is not — see `canDelete` above. */
  canDelete?: boolean;
  /** Unified bulk actions over the whole selection (files + folders). Non-null
   *  only when 2+ rows are selected; shown in any selected row's `…` menu. */
  bulkSelection: ProjectFileMenuMultiSelection | null;
  onRenameFile: (fileId: string, newName: string) => void | Promise<void>;
  onMoveFile: (fileId: string, newParentFolderId: string | null) => void | Promise<void>;
  onCopyFile?: (fileId: string, targetFolderId: string | null) => void | Promise<void>;
  onDeleteFile: (fileId: string) => Promise<boolean>;
}

function FileTableRow({
  file,
  displayName,
  depth,
  canEdit,
  canDelete,
  selected,
  selectionChecked,
  onSelectionChange,
  onOpenFile,
  folders,
  bulkSelection,
  onRenameFile,
  onMoveFile,
  onCopyFile,
  onDeleteFile,
}: FileTableRowProps) {
  const isGenerated = file.kind === "generated_artifact";
  const inMultiSelection = selectionChecked && !!bulkSelection;

  return (
    <TableRow
      draggable={canEdit}
      onDragStart={(event) => {
        if (!canEdit) return;
        writeDragItem(event, { kind: "file", id: file.id });
      }}
      className={cn(ROW_CLASSNAME, "cursor-pointer", selected && "bg-muted/60")}
    >
      <TableCell className={cn("w-full max-w-0", ROW_GUTTER_LEFT)}>
        <button
          type="button"
          onClick={() => onOpenFile(file)}
          data-list-row="true"
          {...{ [FILE_ROW_ID_ATTRIBUTE]: file.id }}
          className="flex w-full min-w-0 items-center gap-2 text-left focus-visible:outline-none phone:gap-3"
          style={nameIndentStyle(depth)}
        >
          <span className={ICON_TILE_CLASSNAME}>
            <ProjectFileThumbnailIcon file={file} className={ROW_ICON_CLASSNAME} />
          </span>
          <span className={NAME_STACK_CLASSNAME}>
            <span className={NAME_CLASSNAME} title={file.name}>
              {displayName}
            </span>
            <span className={META_CLASSNAME}>
              {formatProjectFileBytes(file.sizeBytes)} · {isGenerated ? "Generated" : formatProjectFileKind(file)} ·{" "}
              {formatRelativeDate(file.createdAt)}
            </span>
          </span>
        </button>
      </TableCell>
      <TableCell className={cn("text-right text-xs text-muted-foreground", DESKTOP_COLUMN_CLASSNAME)}>
        {formatProjectFileBytes(file.sizeBytes)}
      </TableCell>
      <TableCell className={cn("text-xs text-muted-foreground", DESKTOP_COLUMN_CLASSNAME)}>
        {isGenerated ? (
          <Badge variant="outline" className="text-muted-foreground">
            Generated
          </Badge>
        ) : (
          formatProjectFileKind(file)
        )}
      </TableCell>
      <TableCell className={cn("text-right text-xs tabular-nums text-muted-foreground", DESKTOP_COLUMN_CLASSNAME)}>
        {formatProjectFileDateTime(file.createdAt)}
      </TableCell>
      <TableCell className={SELECT_CELL_CLASSNAME}>
        <ProjectListSelectionCheckbox
          checked={selectionChecked}
          onChange={onSelectionChange}
          ariaLabel={`Select file ${displayName}`}
        />
      </TableCell>
      <TableCell className={GUTTER_RIGHT}>
        <div className="flex items-center justify-end gap-0.5">
          <ProjectFileMenu
            file={file}
            displayName={displayName}
            triggerClassName={ROW_MENU_TRIGGER_CLASSNAME}
            folders={folders}
            canEdit={canEdit}
            {...(canDelete === undefined ? {} : { canDelete })}
            canRename={canRenameProjectListFileName(file.name)}
            onRename={(newName) => onRenameFile(file.id, newName)}
            onMove={(newParentFolderId) => onMoveFile(file.id, newParentFolderId)}
            {...(onCopyFile && canRenameProjectListFileName(file.name)
              ? { onDuplicate: () => onCopyFile(file.id, file.parentFolderId ?? null) }
              : {})}
            onDelete={() => onDeleteFile(file.id)}
            {...(inMultiSelection && bulkSelection ? { multiSelection: bulkSelection } : {})}
          />
        </div>
      </TableCell>
    </TableRow>
  );
}

function ProjectListSelectionCheckbox({
  checked,
  onChange,
  ariaLabel,
}: {
  checked: boolean;
  onChange: (selected: boolean) => void;
  ariaLabel: string;
}) {
  return (
    <Checkbox
      checked={checked}
      onCheckedChange={(next) => onChange(next === true)}
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      aria-label={ariaLabel}
      className={CHECKBOX_CLASSNAME}
    />
  );
}

function EmptyFolderRow({ depth }: { depth: number }) {
  return (
    <TableRow className={ROW_CLASSNAME}>
      <TableCell
        colSpan={6}
        className={cn("text-xs text-muted-foreground phone:text-sm", ROW_GUTTER_LEFT, GUTTER_RIGHT)}
      >
        <span style={nameIndentStyle(depth)}>This folder is empty</span>
      </TableCell>
    </TableRow>
  );
}

function nameIndentStyle(depth: number): React.CSSProperties {
  return { paddingLeft: Math.min(Math.max(depth, 0), 6) * 16 };
}

function generationMatchesQuery(generation: ProjectListPendingGeneration, query: string): boolean {
  // The stored text and the text the row shows (readable paths) both match.
  const text = `${generation.title ?? ""} ${generation.brief}`;
  return `${text} ${displayPaths(text)}`.toLowerCase().includes(query);
}

function pendingGenerationStatusLabel(status: string): string {
  if (status === TASK_DISPLAY_STATUS.ACCEPTED) return "Generation starting...";
  if (status === TASK_DISPLAY_STATUS.QUEUED) return "Generation queued...";
  if (status === TASK_DISPLAY_STATUS.COMPACTING) return "Preparing context...";
  if (status === TASK_DISPLAY_STATUS.REVIEW) return "Reviewing output...";
  return "Generation in progress...";
}

type ProjectListDragItem = { kind: "folder" | "file"; id: string };

const PROJECT_LIST_DRAG_MIME = "application/x-somic-project-list-item";
const PROJECT_LIST_ROOT_TARGET = "__root__";

function writeDragItem(event: DragEvent, item: ProjectListDragItem): void {
  event.dataTransfer.setData(PROJECT_LIST_DRAG_MIME, JSON.stringify(item));
  event.dataTransfer.effectAllowed = "move";
}

function hasProjectListDragItem(event: DragEvent): boolean {
  return Array.from(event.dataTransfer.types).includes(PROJECT_LIST_DRAG_MIME);
}

function hasDesktopFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer.types).includes("Files");
}

function readDesktopFiles(event: DragEvent): File[] {
  return Array.from(event.dataTransfer.files ?? []);
}

function isTextEditingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    Boolean(target.closest('[contenteditable="true"]'))
  );
}

function readDragItem(event: DragEvent): ProjectListDragItem | null {
  try {
    const raw = event.dataTransfer.getData(PROJECT_LIST_DRAG_MIME);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ProjectListDragItem>;
    if ((parsed.kind === "folder" || parsed.kind === "file") && typeof parsed.id === "string") {
      return { kind: parsed.kind, id: parsed.id };
    }
  } catch {
    return null;
  }
  return null;
}
