import { listAllFiles, type ProjectFile } from "@/api/files";

/**
 * Name filter the server applies before paging, so a project of 150k files
 * pages through its few hundred HTML files instead of the whole catalog. It
 * matches every `.html`/`.htm` name; a `text/html` row named without either
 * extension is not returned. Studio derives that mime type from the extension,
 * so no produced file is lost.
 */
export const HTML_FILE_NAME_QUERY = ".htm";

/** Every project file whose name or purpose contains `.htm`; callers keep the HTML ones. */
export function listHtmlNamedFiles(projectId: string, signal?: AbortSignal): Promise<ProjectFile[]> {
  return listAllFiles({ projectId, q: HTML_FILE_NAME_QUERY }, undefined, undefined, signal ? { signal } : {});
}
