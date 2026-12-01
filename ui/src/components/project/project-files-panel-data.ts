import type { ProjectFile } from "@/api/files";
import type { ProjectFolder } from "@/api/folders";
import { buildFolderPathsById } from "@/lib/folder-path";
import { canonicalFilePath } from "@/lib/video-editor/canonical-file-path";
import { COMPOSITION_DOC_PATH } from "@/lib/video-editor/composition-doc";
import { partitionProjectFiles } from "./project-generated-file";

/** A namesake JSON file must not navigate away to a different timeline. */
export function isCanonicalVideoComposition(file: ProjectFile | null, folders: readonly ProjectFolder[]): boolean {
  return Boolean(
    file &&
      !file.deletedAt &&
      file.uploadStatus === "active" &&
      canonicalFilePath(file, buildFolderPathsById(folders)) === COMPOSITION_DOC_PATH,
  );
}

/** Uploads first, then generated artifacts — the order the Files browser shows. */
export function orderProjectFilesForList(files: readonly ProjectFile[]): ProjectFile[] {
  const { uploaded, generated } = partitionProjectFiles(files);
  return [...uploaded, ...generated];
}
