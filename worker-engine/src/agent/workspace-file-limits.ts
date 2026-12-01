export const DEFAULT_WORKSPACE_FILE_MAX_BYTES = 20 * 1024 * 1024;
export const GENERATED_VIDEO_MAX_WORKSPACE_FILE_BYTES = 512 * 1024 * 1024;

const GENERATED_VIDEO_EXTENSIONS = [".mp4", ".webm"] as const;

export function maxWorkspaceFileBytes(file: { path: string; mimeType: string }): number {
  const lowerPath = file.path.toLowerCase();
  if (
    file.mimeType.startsWith("video/") ||
    GENERATED_VIDEO_EXTENSIONS.some((extension) => lowerPath.endsWith(extension))
  ) {
    return GENERATED_VIDEO_MAX_WORKSPACE_FILE_BYTES;
  }
  return DEFAULT_WORKSPACE_FILE_MAX_BYTES;
}
