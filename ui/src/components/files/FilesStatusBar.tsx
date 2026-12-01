import type { ReactElement } from "react";
import type { ProjectFile } from "@/api/files";
import type { ProjectFolder } from "@/api/folders";
import { formatProjectFileBytes, sumProjectFileBytes } from "@/components/project/project-file-format";

/**
 * Finder-style status bar under the Files views: what the project holds and
 * what it weighs.
 *
 * Project-wide, not folder-scoped — "how much does this take" is a question
 * about the whole thing, and the answer should not change as you walk into
 * folders.
 */
export function FilesStatusBar({
  files,
  folders,
  catalogReady,
  canUpload = false,
}: {
  files: readonly ProjectFile[];
  folders: readonly ProjectFolder[];
  /** False while the paginated catalog is still arriving. A count or a total
   *  taken from a partial page is a confident number that quietly grows, so the
   *  bar says it is still loading instead. */
  catalogReady: boolean;
  canUpload?: boolean;
}): ReactElement {
  const itemCount = files.length + folders.length;
  const totalSize = formatProjectFileBytes(sumProjectFileBytes(files));

  return (
    <div
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border bg-background px-3 py-2.5 text-xs text-muted-foreground phone:text-sm"
      data-testid="files-status-bar"
    >
      <span className="min-w-0 truncate">
        {catalogReady ? (
          <>
            {itemCount} {itemCount === 1 ? "item" : "items"}
            {totalSize !== "—" && ` · ${totalSize}`}
          </>
        ) : (
          "Loading project contents…"
        )}
      </span>
      {canUpload && <span className="shrink-0 phone:hidden">Drop files anywhere to upload</span>}
    </div>
  );
}
