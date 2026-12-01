export function isTransientWorkspaceFile(path: string, deleted: boolean): boolean {
  if (!deleted) return false;
  const filename = path.split("/").pop() ?? path;
  return filename.includes(".tmp.");
}
