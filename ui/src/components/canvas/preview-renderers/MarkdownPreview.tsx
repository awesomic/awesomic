import { type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  buildFileUrl,
  CwdFileRequestError,
  SESSION_FILE_EDIT_IN_PROGRESS_CODE,
  SESSION_FILE_PARTIAL_COMMIT_CODE,
  SESSION_FILE_SYNC_FAILED_CODE,
  type WriteFileResponse,
} from "../../../api/cwd-files";
import { useAppUpdateBlocker } from "../../../hooks/use-app-update-safety";
import { useCwdFile } from "../../../hooks/use-cwd-file";
import { markdownMediaWorkspacePath } from "../../../lib/markdown-image-ref";
import { type ProjectLinkRef, resolveProjectLinkRefPath } from "../../../lib/project-html-asset-ref";
import { PROJECT_COMPUTER_STARTING_LABEL } from "../../../lib/runtime-preparation";
import type { TaskConversationAccessLossHandler } from "../../../lib/task-conversation-access-loss";
import { useProjectComputerStarting } from "../../../stores/project-computer-store";
import type { PreviewCommentConfig } from "../../comments/MarkdownCommentLayer";
import { Button } from "../../ui/button";
import { Textarea } from "../../ui/textarea";
import { MarkdownDocument } from "./MarkdownDocument";
import type { PreviewRendererProps } from "./renderer-utils";

export { renderSanitizedMarkdown } from "./MarkdownDocument";

interface MarkdownPreviewProps extends PreviewRendererProps {
  canEdit?: boolean;
  onSaved?: (result: WriteFileResponse) => void;
  accessScopeKey?: string | null;
  onAccessLoss?: TaskConversationAccessLossHandler;
  loadErrorFallback?: ReactElement;
  /** A save waits while the project's computer starts; the button says so. */
  projectId?: string | null;
  /** Opens a project file or folder the document links to; without it those links stay inert. */
  onOpenLink?: ((target: ProjectLinkRef) => void) | undefined;
  /** Comments on passages of the document, shown while it is previewed (not while it is edited). */
  comments?: PreviewCommentConfig | null;
}

export function markdownLoadErrorCopy(status: number | null): string {
  if (status === 404) return "This Markdown file was deleted or is not available yet.";
  if (status === 401 || status === 403) return "You don't have permission to read this Markdown file.";
  return "This Markdown file is temporarily unavailable.";
}

export function markdownSaveErrorCopy(code: string | null): string {
  if (code === SESSION_FILE_EDIT_IN_PROGRESS_CODE) {
    return "The agent is still working in this file. Wait for the session to finish, then retry.";
  }
  if (code === SESSION_FILE_SYNC_FAILED_CODE) {
    return "The durable save failed, so the original workspace file was restored. Your draft is preserved.";
  }
  if (code === SESSION_FILE_PARTIAL_COMMIT_CODE) {
    return "The save outcome couldn't be confirmed. Copy your draft, reload, and reconcile the file before editing again.";
  }
  return "Save failed. Your draft is preserved so you can retry.";
}

export function MarkdownPreview({
  sessionId,
  path,
  canEdit = false,
  onSaved,
  accessScopeKey = null,
  onAccessLoss,
  loadErrorFallback,
  projectId = null,
  onOpenLink,
  comments = null,
}: MarkdownPreviewProps): ReactElement {
  const computerStarting = useProjectComputerStarting(projectId);
  const { state, load, save } = useCwdFile(sessionId, path, {
    accessScopeKey,
    ...(onAccessLoss ? { onAccessLoss } : {}),
  });
  const [mode, setMode] = useState<"preview" | "edit">("preview");
  const [draft, setDraft] = useState("");
  const [savedContent, setSavedContent] = useState("");
  // The first ready render comes before the effect below copies the file into the
  // draft; until then the document is not empty, just not loaded, and must not
  // read as an empty file (every passage comment would briefly show as gone).
  const [seeded, setSeeded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<{ message: string; partialCommit: boolean } | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const saveRef = useRef<() => void>(() => undefined);
  const dirty = draft !== savedContent;
  useAppUpdateBlocker(dirty || saving || saveError !== null);
  const filename = useMemo(() => path.split("/").pop() ?? path, [path]);
  const resolveImage = useCallback(
    (reference: string) => {
      const imagePath = markdownMediaWorkspacePath(reference, path);
      return imagePath ? buildFileUrl(sessionId, imagePath) : null;
    },
    [path, sessionId],
  );
  const resolveLink = useCallback((reference: string) => resolveProjectLinkRefPath(reference, path), [path]);
  const links = useMemo(
    () => (onOpenLink ? { resolve: resolveLink, open: onOpenLink } : undefined),
    [onOpenLink, resolveLink],
  );

  useEffect(() => {
    if (state.kind !== "ready") return;
    setDraft(state.content);
    setSavedContent(state.content);
    setSaveError(null);
    setSeeded(true);
  }, [state]);

  const handleSave = useCallback(async () => {
    if (!canEdit || !dirty || saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      const result = await save(draft);
      if (!result) return;
      const refreshed = await load();
      if (!refreshed) {
        setSaveError({
          message: "The file saved durably, but Preview couldn't refresh it. Retry loading before making another edit.",
          partialCommit: false,
        });
        onSaved?.(result);
        return;
      }
      setDraft(refreshed.content);
      setSavedContent(refreshed.content);
      onSaved?.(result);
    } catch (error) {
      const code = error instanceof CwdFileRequestError ? error.code : null;
      setSaveError({
        message: markdownSaveErrorCopy(code),
        partialCommit: code === SESSION_FILE_PARTIAL_COMMIT_CODE,
      });
    } finally {
      setSaving(false);
    }
  }, [canEdit, dirty, draft, load, onSaved, save, saving]);

  useEffect(() => {
    saveRef.current = () => {
      void handleSave();
    };
  }, [handleSave]);

  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        event.key.toLowerCase() === "s" &&
        document.activeElement === textareaRef.current
      ) {
        event.preventDefault();
        saveRef.current();
      }
    };
    window.addEventListener("keydown", handleShortcut);
    return () => window.removeEventListener("keydown", handleShortcut);
  }, []);

  if (state.kind === "idle" || state.kind === "loading" || (state.kind === "ready" && !seeded)) {
    return (
      <div className="flex h-full items-center justify-center text-xs text-muted-foreground">Loading Markdown…</div>
    );
  }

  if (state.kind === "error") {
    if (loadErrorFallback) return loadErrorFallback;
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
        <p className="text-sm text-destructive">{markdownLoadErrorCopy(state.status)}</p>
        <Button type="button" size="sm" variant="outline" onClick={() => void load()}>
          Retry
        </Button>
      </div>
    );
  }

  return (
    <section className="flex h-full min-h-0 flex-col bg-background">
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-border bg-muted px-3 py-2">
        <div className="flex min-w-0 items-center gap-3">
          <span className="truncate font-mono text-xs text-muted-foreground">{filename}</span>
          <div className="flex items-center rounded-md border border-border bg-background p-0.5">
            <Button
              type="button"
              size="xs"
              variant={mode === "preview" ? "secondary" : "ghost"}
              onClick={() => setMode("preview")}
            >
              Preview
            </Button>
            {canEdit ? (
              <Button
                type="button"
                size="xs"
                variant={mode === "edit" ? "secondary" : "ghost"}
                onClick={() => setMode("edit")}
              >
                Edit
              </Button>
            ) : null}
          </div>
        </div>
        {canEdit ? (
          <div className="flex shrink-0 items-center gap-2">
            <span className="text-xs text-muted-foreground">{saving ? "Saving" : dirty ? "Unsaved" : "Saved"}</span>
            <Button type="button" size="sm" onClick={() => void handleSave()} disabled={!dirty || saving}>
              {saving ? (computerStarting ? PROJECT_COMPUTER_STARTING_LABEL : "Saving…") : "Save"}
            </Button>
          </div>
        ) : null}
      </header>

      {saveError ? (
        <div
          className={
            saveError.partialCommit
              ? "border-b border-destructive bg-destructive/10 px-4 py-3 text-sm text-destructive"
              : "border-b border-border bg-muted px-4 py-3 text-sm text-foreground"
          }
          role="alert"
        >
          <p>{saveError.message}</p>
          {!saveError.partialCommit ? (
            <Button type="button" size="sm" variant="outline" className="mt-2" onClick={() => void handleSave()}>
              Retry save
            </Button>
          ) : null}
        </div>
      ) : null}

      {mode === "edit" && canEdit ? (
        <Textarea
          ref={textareaRef}
          aria-label={`Edit ${filename}`}
          value={draft}
          spellCheck={false}
          onChange={(event) => setDraft(event.target.value)}
          className="min-h-0 flex-1 resize-none rounded-none border-0 p-5 font-mono text-sm focus-visible:ring-0"
        />
      ) : (
        <MarkdownDocument
          source={draft}
          resolveImage={resolveImage}
          links={links}
          {...(comments ? { comments } : {})}
        />
      )}
    </section>
  );
}
