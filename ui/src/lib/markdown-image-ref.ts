import type { ProjectFile } from "@/api/files";
import type { ProjectFolder } from "@/api/folders";
import { buildFolderPathsById } from "./folder-path";
import { projectFilePath } from "./project-file-path";
import { resolveProjectAssetRefPath, resolveProjectFileForHtmlRef } from "./project-html-asset-ref";
import { isVideoFileName } from "./video-preview";

/**
 * Formats a Markdown preview shows inline. SVG is left out: project files serve
 * it as a download, so an `<img>` of one would paint a broken icon.
 */
const MARKDOWN_IMAGE_PATH = /\.(png|jpe?g|webp|gif|avif)$/i;

export type MarkdownMediaKind = "image" | "video";

/**
 * Whether a path (or a reference, ignoring its query and fragment) names an
 * image, a video, or neither. A percent-encoded reference (`film%2Flaunch%2Emp4`)
 * is classified by its decoded path, the one the media resolvers look up.
 */
export function markdownMediaKind(path: string): MarkdownMediaKind | null {
  const bare = decodedPath(path.split(/[?#]/)[0] ?? "");
  if (MARKDOWN_IMAGE_PATH.test(bare)) return "image";
  if (isVideoFileName(bare)) return "video";
  return null;
}

function decodedPath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/**
 * The workspace path an image or video reference in the Markdown file at
 * `markdownPath` shows, or `null` when it is remote, escapes the project, or is
 * not media. References resolve against the Markdown file's folder, by the same
 * URL→path rule as a generated page's assets.
 */
export function markdownMediaWorkspacePath(reference: string, markdownPath: string): string | null {
  const path = resolveProjectAssetRefPath(reference, markdownPath);
  return path && markdownMediaKind(path) ? path : null;
}

/** The project file an image or video reference in `markdownFile` shows, or `null` (see `markdownMediaWorkspacePath`). */
export function markdownMediaProjectFile(
  reference: string,
  markdownFile: ProjectFile,
  files: readonly ProjectFile[],
  folders: readonly ProjectFolder[],
): ProjectFile | null {
  const media = resolveProjectFileForHtmlRef(reference, markdownFile, files, folders);
  if (!media) return null;
  return markdownMediaKind(projectFilePath(media, buildFolderPathsById(folders)).path) ? media : null;
}
