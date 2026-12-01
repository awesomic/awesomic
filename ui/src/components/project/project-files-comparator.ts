import type { ProjectFile } from "@/api/files";
import {
  type GeneratedFileTreeChild,
  type GeneratedFileTreeChildComparator,
  treeChildId,
  treeChildKindRank,
  treeChildSourceName,
} from "./generated-file-tree";
import { formatProjectFileKind } from "./project-file-format";

/**
 * The one ordering rule the Files surface uses, in both views.
 *
 * Shape: folders first, then `direction × (chosen key, name)`, then a stable id.
 *
 * Two parts of that are deliberate rather than incidental:
 *
 * - **Folders lead.** The grid groups them ahead of files, so the list has to as
 *   well; two views of the same folder disagreeing on where folders sit reads as
 *   a bug regardless of which order is "right".
 * - **The direction covers the name tiebreak.** Folders and projected virtual
 *   folders carry no kind and no size, so their key comparison is always a tie —
 *   if the tiebreak did not flip with the direction, the Ascending/Descending
 *   control would do nothing at all to any folder.
 *
 * Lives in its own module per AGENTS.md § Large-file rule: `ProjectListView` is
 * past 1300 lines, and a pure comparator belongs where it can be unit-tested.
 */

export type ProjectFilesSortColumn = "name" | "size" | "kind" | "date";
export type ProjectFilesSortDirection = "asc" | "desc";

/** Folder rows carry no kind or size, so those keys fall back to the name. */
const FOLDER_KIND_LABEL = "Folder";

function childKind(child: GeneratedFileTreeChild): string {
  return child.kind === "file" ? formatProjectFileKind(child.file) : FOLDER_KIND_LABEL;
}

/**
 * "Date" means `createdAt` everywhere. The grid used to read `updatedAt` while
 * the list read `createdAt`, so one Sort choice produced two different orders
 * and only the list's matched the date column the user could actually see.
 */
function childCreatedAt(child: GeneratedFileTreeChild): string {
  if (child.kind === "file") return child.file.createdAt;
  if (child.kind === "real_folder") return child.folder.createdAt;
  // A virtual folder is a projection of generated file paths — it has no
  // timestamp of its own, so it sorts on its name.
  return "";
}

function childSize(child: GeneratedFileTreeChild): number {
  return child.kind === "file" ? Number(child.file.sizeBytes) || 0 : 0;
}

function isFolder(child: GeneratedFileTreeChild): boolean {
  return child.kind !== "file";
}

export function buildProjectFilesComparator(
  column: ProjectFilesSortColumn,
  direction: ProjectFilesSortDirection,
): GeneratedFileTreeChildComparator {
  const dir = direction === "asc" ? 1 : -1;
  return (left, right) => {
    const folderFirst = Number(isFolder(right)) - Number(isFolder(left));
    if (folderFirst !== 0) return folderFirst;
    let primary = 0;
    if (column === "name") primary = treeChildSourceName(left).localeCompare(treeChildSourceName(right));
    else if (column === "kind") primary = childKind(left).localeCompare(childKind(right));
    else if (column === "size") primary = childSize(left) - childSize(right);
    else primary = childCreatedAt(left).localeCompare(childCreatedAt(right));
    const byName = treeChildSourceName(left).localeCompare(treeChildSourceName(right));
    return (
      dir * (primary || byName) ||
      treeChildKindRank(left) - treeChildKindRank(right) ||
      treeChildId(left).localeCompare(treeChildId(right))
    );
  };
}

/** Destination pickers stay name-ascending: a move target list is not a view of the data. */
export function compareByNameAscending<T extends { name: string; id: string }>(left: T, right: T): number {
  return left.name.localeCompare(right.name) || left.id.localeCompare(right.id);
}

/** Files still need their own ordering for anything that consumes the flat list. */
export function compareProjectFiles(
  column: ProjectFilesSortColumn,
  direction: ProjectFilesSortDirection,
): (left: ProjectFile, right: ProjectFile) => number {
  const dir = direction === "asc" ? 1 : -1;
  return (left, right) => {
    let primary = 0;
    if (column === "name") primary = left.name.localeCompare(right.name);
    else if (column === "size") primary = (Number(left.sizeBytes) || 0) - (Number(right.sizeBytes) || 0);
    else if (column === "kind") primary = formatProjectFileKind(left).localeCompare(formatProjectFileKind(right));
    else primary = left.createdAt.localeCompare(right.createdAt);
    return dir * (primary || left.name.localeCompare(right.name)) || left.id.localeCompare(right.id);
  };
}
