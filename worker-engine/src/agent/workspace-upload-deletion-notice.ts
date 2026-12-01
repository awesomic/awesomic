export function buildWorkspaceUploadDeletionNotice(paths: readonly string[]): string | null {
  const sortedPaths = [...new Set(paths)].sort((left, right) => left.localeCompare(right));
  if (sortedPaths.length === 0) return null;
  const noun = sortedPaths.length === 1 ? "file needs" : "files need";
  return `${sortedPaths.length} user-uploaded ${noun} your confirmation to delete: ${sortedPaths
    .map((path) => `\`${path}\``)
    .join(", ")}`;
}
