import { type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError } from "../../api/client";
import {
  buildStreamUrl,
  fetchFileTextPreview,
  PROMPT_ATTACHMENT_TEXT_PREVIEW_MAX_BYTES,
  type ProjectFile,
} from "../../api/files";
import type { ProjectFolder } from "../../api/folders";
import { buildFolderPathsById } from "../../lib/folder-path";
import { markdownMediaProjectFile } from "../../lib/markdown-image-ref";
import { projectFilePath } from "../../lib/project-file-path";
import { type ProjectLinkRef, resolveProjectLinkRefPath } from "../../lib/project-html-asset-ref";
import { useFoldersStore } from "../../stores/folders-store";
import { MarkdownDocument } from "../canvas/preview-renderers/MarkdownDocument";
import { Button } from "../ui/button";
import { cn } from "../ui/cn";

export interface ProjectMarkdownPreviewProps {
  file: ProjectFile;
  /** The whole project's files, so the document's own images can show. */
  files?: readonly ProjectFile[] | undefined;
  className?: string;
  /** Opens a project file or folder the document links to; without it those links stay inert. */
  onOpenLink?: ((target: ProjectLinkRef) => void) | undefined;
}

const EMPTY_FILES: readonly ProjectFile[] = [];
const EMPTY_FOLDERS: readonly ProjectFolder[] = [];

type ProjectMarkdownState =
  | { kind: "loading"; requestKey: string }
  | { kind: "ready"; requestKey: string; source: string; truncated: boolean }
  | { kind: "error"; requestKey: string; message: string };

export function projectMarkdownLoadErrorCopy(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 404) return "This Markdown file was deleted or is not available yet.";
    if (error.status === 401 || error.status === 403) {
      return "You don't have permission to read this Markdown file.";
    }
  }
  return "This Markdown file is temporarily unavailable.";
}

export function ProjectMarkdownPreview({
  file,
  files = EMPTY_FILES,
  className,
  onOpenLink,
}: ProjectMarkdownPreviewProps): ReactElement {
  // The folder chain is the authoritative half of the path rule; empty until cached, which degrades to the stamp.
  const folders = useFoldersStore((state) => state.byProject[file.projectId]) ?? EMPTY_FOLDERS;
  const latest = useRef({ file, files, folders });
  latest.current = { file, files, folders };
  // A catalog refresh hands over new arrays with the same rows; only a real change
  // to what a path can name builds a new resolver and re-resolves the document.
  const catalogKey = useMemo(() => projectImageCatalogKey(file, files, folders), [file, files, folders]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `catalogKey` stands in for the catalog's content.
  const resolveImage = useCallback(
    (reference: string) => {
      const current = latest.current;
      const image = markdownMediaProjectFile(reference, current.file, current.files, current.folders);
      return image ? buildStreamUrl(image.id) : null;
    },
    [catalogKey],
  );
  // Links resolve against the document's own folder, by the same path rule as its images.
  const documentPath = useMemo(() => projectFilePath(file, buildFolderPathsById(folders)).path, [file, folders]);
  const resolveLink = useCallback(
    (reference: string) => resolveProjectLinkRefPath(reference, documentPath),
    [documentPath],
  );
  const links = useMemo(
    () => (onOpenLink ? { resolve: resolveLink, open: onOpenLink } : undefined),
    [onOpenLink, resolveLink],
  );
  const targetKey = useMemo(() => `${file.id}:${file.currentVersionId ?? ""}`, [file.currentVersionId, file.id]);
  const [retryAttempt, setRetryAttempt] = useState(0);
  const requestKey = `${targetKey}:${retryAttempt}`;
  const [state, setState] = useState<ProjectMarkdownState>({ kind: "loading", requestKey });

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    setState({ kind: "loading", requestKey });
    void fetchFileTextPreview(file.id, {
      sizeBytes: file.sizeBytes ?? PROMPT_ATTACHMENT_TEXT_PREVIEW_MAX_BYTES,
      signal: controller.signal,
    })
      .then(({ text, truncated }) => {
        if (!cancelled) setState({ kind: "ready", requestKey, source: text, truncated });
      })
      .catch((error: unknown) => {
        if (!cancelled && !controller.signal.aborted) {
          setState({ kind: "error", requestKey, message: projectMarkdownLoadErrorCopy(error) });
        }
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [file.id, file.sizeBytes, requestKey]);

  const visibleState: ProjectMarkdownState = state.requestKey === requestKey ? state : { kind: "loading", requestKey };

  return (
    <section className={cn("flex h-full min-h-0 flex-col bg-background", className)}>
      {visibleState.kind === "loading" ? (
        <div className="flex min-h-0 flex-1 items-center justify-center text-xs text-muted-foreground">
          Loading Markdown…
        </div>
      ) : visibleState.kind === "error" ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <p className="text-sm text-destructive">{visibleState.message}</p>
          <Button type="button" size="sm" variant="outline" onClick={() => setRetryAttempt((attempt) => attempt + 1)}>
            Retry
          </Button>
        </div>
      ) : (
        <>
          {visibleState.truncated ? (
            <p className="shrink-0 border-b border-border px-4 py-2 text-xs text-muted-foreground" role="status">
              Preview truncated. Download the file to read the rest.
            </p>
          ) : null}
          <MarkdownDocument source={visibleState.source} resolveImage={resolveImage} links={links} />
        </>
      )}
    </section>
  );
}

/** What a Markdown image reference can resolve to: every row's identity, bytes and place. */
function projectImageCatalogKey(
  file: ProjectFile,
  files: readonly ProjectFile[],
  folders: readonly ProjectFolder[],
): string {
  const rows = files.map((row) =>
    [row.id, row.name, row.parentFolderId, row.storagePath, row.deletedAt, String(row.metadata?.sourcePath ?? "")].join(
      "\u0000",
    ),
  );
  const folderRows = folders.map((folder) => [folder.id, folder.name, folder.parentFolderId].join("\u0000"));
  return [file.id, file.name, file.parentFolderId, ...rows, "", ...folderRows].join("\u0001");
}
