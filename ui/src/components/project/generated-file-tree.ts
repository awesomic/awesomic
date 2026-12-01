import type { ProjectFile } from "../../api/files";
import type { ProjectFolder } from "../../api/folders";

const GENERATED_FOLDER_ID_PREFIX = "generated-folder:";
const ENCODED_PATH_SEPARATOR = /%(?:2f|5c)/i;

export interface FilesLocation {
  projectId: string;
  realFolderId: string | null;
  virtualPath: string[];
}

export interface GeneratedFileEntry {
  file: ProjectFile;
  displayName: string;
}

export interface GeneratedVirtualFolder {
  kind: "virtual_folder";
  id: string;
  sourceName: string;
  label: string;
  path: string[];
  location: FilesLocation;
  children: GeneratedFileTreeChild[];
  virtualFolders: GeneratedVirtualFolder[];
  files: GeneratedFileEntry[];
}

export type GeneratedFileTreeChild =
  | {
      kind: "real_folder";
      folder: ProjectFolder;
      label: string;
    }
  | GeneratedVirtualFolder
  | {
      kind: "file";
      file: ProjectFile;
      displayName: string;
    };

/**
 * Orders the children of one tree level. Defaults to name-ascending; the list
 * view passes its own so the toolbar's Sort key and direction actually reach
 * the rows (before this hook every level was hard-sorted by name, which made
 * the Sort dropdown inert in list view).
 */
export type GeneratedFileTreeChildComparator = (left: GeneratedFileTreeChild, right: GeneratedFileTreeChild) => number;

export interface GeneratedFileTreeProjection {
  location: FilesLocation;
  children: GeneratedFileTreeChild[];
  realFolders: ProjectFolder[];
  virtualFolders: GeneratedVirtualFolder[];
  files: GeneratedFileEntry[];
}

export type FilesBreadcrumb =
  | {
      kind: "root";
      label: "Files";
      location: FilesLocation;
    }
  | {
      kind: "real_folder";
      label: string;
      folder: ProjectFolder;
      location: FilesLocation;
    }
  | {
      kind: "virtual_folder";
      label: string;
      location: FilesLocation;
    };

interface MutableVirtualFolder {
  sourceName: string;
  path: string[];
  children: Map<string, MutableVirtualFolder>;
  files: GeneratedFileEntry[];
}

export function parseGeneratedFilePath(name: string): string[] | null {
  if (name.includes("\\") || ENCODED_PATH_SEPARATOR.test(name)) return null;
  const parts = name.split("/");
  if (parts.length < 2 || parts.some((part) => part === "" || part === "." || part === "..")) return null;
  return parts;
}

export function buildGeneratedVirtualFolderId(location: FilesLocation, virtualPath: readonly string[]): string {
  const projectScope = encodeURIComponent(location.projectId);
  const parentScope = location.realFolderId === null ? "root" : `folder=${encodeURIComponent(location.realFolderId)}`;
  const encodedPath = virtualPath.map((part) => encodeURIComponent(part)).join("/");
  return `${GENERATED_FOLDER_ID_PREFIX}project=${projectScope}:parent=${parentScope}:path=${encodedPath}`;
}

export function buildGeneratedFileTreeProjection({
  location,
  folders,
  files,
  compareChildren,
}: {
  location: FilesLocation;
  folders: readonly ProjectFolder[];
  files: readonly ProjectFile[];
  compareChildren?: GeneratedFileTreeChildComparator | undefined;
}): GeneratedFileTreeProjection {
  const compare = compareChildren ?? compareTreeChildren;
  const scopedFiles = files.filter(
    (file) =>
      file.projectId === location.projectId && (file.parentFolderId ?? null) === (location.realFolderId ?? null),
  );
  const realFolders =
    location.virtualPath.length === 0
      ? folders
          .filter(
            (folder) =>
              folder.projectId === location.projectId &&
              (folder.parentFolderId ?? null) === (location.realFolderId ?? null),
          )
          .sort(compareFolders)
      : [];
  const directFiles: GeneratedFileEntry[] = [];
  const virtualRoots = new Map<string, MutableVirtualFolder>();

  for (const file of scopedFiles) {
    const parts = parseGeneratedFilePath(file.name);
    if (!parts) {
      if (location.virtualPath.length === 0) directFiles.push({ file, displayName: file.name });
      continue;
    }

    const fileFolderPath = parts.slice(0, -1);
    if (!startsWithExactPath(fileFolderPath, location.virtualPath)) continue;
    const remainingFolderPath = fileFolderPath.slice(location.virtualPath.length);
    const displayName = parts.at(-1);
    if (!displayName) continue;
    const entry = { file, displayName };
    if (remainingFolderPath.length === 0) {
      directFiles.push(entry);
      continue;
    }

    let siblings = virtualRoots;
    let node: MutableVirtualFolder | undefined;
    const path = [...location.virtualPath];
    for (const segment of remainingFolderPath) {
      path.push(segment);
      node = siblings.get(segment);
      if (!node) {
        node = {
          sourceName: segment,
          path: [...path],
          children: new Map(),
          files: [],
        };
        siblings.set(segment, node);
      }
      siblings = node.children;
    }
    if (node) node.files.push(entry);
  }

  directFiles.sort(compareFileEntries);
  const virtualFolders = materializeVirtualFolders(location, virtualRoots, directFiles, realFolders, compare);
  const children: GeneratedFileTreeChild[] = [
    ...realFolders.map((folder) => ({ kind: "real_folder" as const, folder, label: folder.name })),
    ...virtualFolders,
    ...directFiles.map((entry) => ({ kind: "file" as const, ...entry })),
  ].sort(compare);

  return {
    location: copyLocation(location),
    children,
    realFolders,
    virtualFolders,
    files: directFiles,
  };
}

export function buildFilesBreadcrumbs(location: FilesLocation, folders: readonly ProjectFolder[]): FilesBreadcrumb[] {
  const rootLocation: FilesLocation = {
    projectId: location.projectId,
    realFolderId: null,
    virtualPath: [],
  };
  const breadcrumbs: FilesBreadcrumb[] = [{ kind: "root", label: "Files", location: rootLocation }];
  const foldersById = new Map(
    folders.filter((folder) => folder.projectId === location.projectId).map((folder) => [folder.id, folder]),
  );
  const realTrail: ProjectFolder[] = [];
  const seen = new Set<string>();
  let cursor = location.realFolderId;

  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const folder = foldersById.get(cursor);
    if (!folder) break;
    realTrail.unshift(folder);
    cursor = folder.parentFolderId;
  }

  for (const folder of realTrail) {
    breadcrumbs.push({
      kind: "real_folder",
      label: folder.name,
      folder,
      location: {
        projectId: location.projectId,
        realFolderId: folder.id,
        virtualPath: [],
      },
    });
  }

  const virtualPath: string[] = [];
  for (const segment of location.virtualPath) {
    virtualPath.push(segment);
    breadcrumbs.push({
      kind: "virtual_folder",
      label: segment,
      location: {
        projectId: location.projectId,
        realFolderId: location.realFolderId,
        virtualPath: [...virtualPath],
      },
    });
  }

  return breadcrumbs;
}

/**
 * The open Files location as the project path a link carries (`Brand/Logos`,
 * `""` at the root) — the inverse of `resolveFilesTargetLocation`, built from the
 * same breadcrumbs the header shows.
 */
export function filesLocationPath(location: FilesLocation, folders: readonly ProjectFolder[]): string {
  return buildFilesBreadcrumbs(location, folders)
    .filter((crumb) => crumb.kind !== "root")
    .map((crumb) => crumb.label)
    .join("/");
}

export function filesLocationExists(
  location: FilesLocation,
  folders: readonly ProjectFolder[],
  files: readonly ProjectFile[],
): boolean {
  if (
    location.realFolderId !== null &&
    !folders.some((folder) => folder.projectId === location.projectId && folder.id === location.realFolderId)
  ) {
    return false;
  }
  if (location.virtualPath.length === 0) return true;

  return files.some((file) => {
    if (file.projectId !== location.projectId || (file.parentFolderId ?? null) !== (location.realFolderId ?? null)) {
      return false;
    }
    const parts = parseGeneratedFilePath(file.name);
    return parts ? startsWithExactPath(parts.slice(0, -1), location.virtualPath) : false;
  });
}

export function resolveFilesLocation(
  location: FilesLocation,
  folders: readonly ProjectFolder[],
  files: readonly ProjectFile[],
): FilesLocation {
  const realLocation: FilesLocation = {
    projectId: location.projectId,
    realFolderId: location.realFolderId,
    virtualPath: [],
  };
  if (!filesLocationExists(realLocation, folders, files)) {
    return {
      projectId: location.projectId,
      realFolderId: null,
      virtualPath: [],
    };
  }

  for (let length = location.virtualPath.length; length > 0; length -= 1) {
    const candidate = {
      ...realLocation,
      virtualPath: location.virtualPath.slice(0, length),
    };
    if (filesLocationExists(candidate, folders, files)) return candidate;
  }
  return realLocation;
}

export function resolveFilesTargetLocation(
  targetPath: string,
  projectId: string,
  folders: readonly ProjectFolder[],
  files: readonly ProjectFile[],
): FilesLocation | null {
  const segments = targetPath.split("/");
  if (
    !targetPath ||
    segments.some((segment) => segment === "" || segment === "." || segment === ".." || segment.includes("\\"))
  ) {
    return null;
  }

  let current: FilesLocation = { projectId, realFolderId: null, virtualPath: [] };
  for (const segment of segments) {
    const projection = buildGeneratedFileTreeProjection({ location: current, folders, files });
    const candidates = [
      ...projection.realFolders.map((folder) => ({
        name: folder.name,
        location: { projectId, realFolderId: folder.id, virtualPath: [] } satisfies FilesLocation,
      })),
      ...projection.virtualFolders.map((folder) => ({
        name: folder.sourceName,
        location: folder.location,
      })),
    ].filter((candidate) => caseInsensitiveName(candidate.name) === caseInsensitiveName(segment));

    if (candidates.length !== 1 || candidates[0]?.name !== segment) return null;
    current = copyLocation(candidates[0].location);
  }
  return current;
}

function materializeVirtualFolders(
  location: FilesLocation,
  nodes: ReadonlyMap<string, MutableVirtualFolder>,
  directFiles: readonly GeneratedFileEntry[],
  realFolders: readonly ProjectFolder[],
  compareChildren: GeneratedFileTreeChildComparator = compareTreeChildren,
): GeneratedVirtualFolder[] {
  const caseInsensitiveCounts = new Map<string, number>();
  for (const node of nodes.values()) {
    const key = caseInsensitiveName(node.sourceName);
    caseInsensitiveCounts.set(key, (caseInsensitiveCounts.get(key) ?? 0) + 1);
  }
  const occupiedNames = new Set([
    ...realFolders.map((folder) => caseInsensitiveName(folder.name)),
    ...directFiles.map((entry) => caseInsensitiveName(entry.displayName)),
  ]);

  return [...nodes.values()]
    .map((node): GeneratedVirtualFolder => {
      const nodeFiles = [...node.files].sort(compareFileEntries);
      const childVirtualFolders = materializeVirtualFolders(location, node.children, nodeFiles, [], compareChildren);
      const children: GeneratedFileTreeChild[] = [
        ...childVirtualFolders,
        ...nodeFiles.map((entry) => ({ kind: "file" as const, ...entry })),
      ].sort(compareChildren);
      const collides =
        (caseInsensitiveCounts.get(caseInsensitiveName(node.sourceName)) ?? 0) > 1 ||
        occupiedNames.has(caseInsensitiveName(node.sourceName));

      return {
        kind: "virtual_folder",
        id: buildGeneratedVirtualFolderId(location, node.path),
        sourceName: node.sourceName,
        label: collides ? `${node.sourceName} (generated)` : node.sourceName,
        path: [...node.path],
        location: {
          projectId: location.projectId,
          realFolderId: location.realFolderId,
          virtualPath: [...node.path],
        },
        children,
        virtualFolders: childVirtualFolders,
        files: nodeFiles,
      };
    })
    .sort((left, right) => compareText(left.sourceName, right.sourceName) || compareText(left.id, right.id));
}

function startsWithExactPath(path: readonly string[], prefix: readonly string[]): boolean {
  return prefix.length <= path.length && prefix.every((segment, index) => path[index] === segment);
}

function copyLocation(location: FilesLocation): FilesLocation {
  return {
    projectId: location.projectId,
    realFolderId: location.realFolderId,
    virtualPath: [...location.virtualPath],
  };
}

function compareFolders(left: ProjectFolder, right: ProjectFolder): number {
  return compareText(left.name, right.name) || compareText(left.id, right.id);
}

function compareFileEntries(left: GeneratedFileEntry, right: GeneratedFileEntry): number {
  return compareText(left.displayName, right.displayName) || compareText(left.file.id, right.file.id);
}

function compareTreeChildren(left: GeneratedFileTreeChild, right: GeneratedFileTreeChild): number {
  const nameComparison = compareText(treeChildSourceName(left), treeChildSourceName(right));
  if (nameComparison !== 0) return nameComparison;
  const kindComparison = treeChildKindRank(left) - treeChildKindRank(right);
  return kindComparison !== 0 ? kindComparison : compareText(treeChildId(left), treeChildId(right));
}

export function treeChildSourceName(child: GeneratedFileTreeChild): string {
  if (child.kind === "real_folder") return child.folder.name;
  if (child.kind === "virtual_folder") return child.sourceName;
  return child.displayName;
}

export function treeChildId(child: GeneratedFileTreeChild): string {
  if (child.kind === "real_folder") return child.folder.id;
  if (child.kind === "virtual_folder") return child.id;
  return child.file.id;
}

export function treeChildKindRank(child: GeneratedFileTreeChild): number {
  if (child.kind === "real_folder") return 0;
  if (child.kind === "virtual_folder") return 1;
  return 2;
}

function compareText(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function caseInsensitiveName(value: string): string {
  return value.toLowerCase();
}
