import type { ProjectFile } from "@/api/files";

/** Project path, not the opaque object-storage key. Folder ownership wins. */
export function canonicalFilePath(file: ProjectFile, folderPaths: ReadonlyMap<string, string>): string {
  if (file.parentFolderId) {
    const folderPath = folderPaths.get(file.parentFolderId);
    if (folderPath) return `${folderPath}/${file.name}`;
  }
  const sourcePath = file.metadata.sourcePath;
  return typeof sourcePath === "string" && sourcePath.length > 0 ? sourcePath : file.name;
}
