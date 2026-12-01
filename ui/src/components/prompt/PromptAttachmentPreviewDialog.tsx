import { ExternalLink, FileWarning, Loader2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { buildStreamUrl, fetchFileTextPreview, getFile, type ProjectFile } from "../../api/files";
import type { ComposerExploreAttachment } from "../../stores/composer-attachment-store";
import { Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../ui";
import type { PromptAttachmentDraft } from "./ImageAttachmentControl";
import {
  classifyPromptAttachmentPreview,
  decodeCompleteUtf8,
  PROMPT_ATTACHMENT_TEXT_PREVIEW_MAX_BYTES,
  type PromptAttachmentPreviewKind,
} from "./prompt-attachment-preview";

export interface PromptAttachmentPreviewTarget {
  id: string;
  draft: PromptAttachmentDraft;
}

interface PromptAttachmentPreviewDialogProps {
  target: PromptAttachmentPreviewTarget | null;
  onClose: () => void;
  onReturnFocus?: (id: string) => void;
}

type PreviewState =
  | { status: "loading" }
  | {
      status: "ready";
      name: string;
      mimeType: string | null;
      sizeBytes: number;
      kind: PromptAttachmentPreviewKind;
      url: string | null;
      text: string | null;
      truncated: boolean;
    }
  | { status: "removed"; name: string }
  | { status: "error"; message: string };

function finiteSize(value: number | string | null): number | null {
  const parsed = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof parsed === "number" && Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

/** A ready upload: a project file, or a file attached privately in a direct message. */
function resolvedFileIsActive(file: ProjectFile): boolean {
  return (file.uploadStatus === "active" || file.uploadStatus === "private") && file.deletedAt === null;
}

function fileName(draft: PromptAttachmentDraft): string {
  return draft.file?.name ?? draft.existing?.name ?? "Attachment";
}

export function PromptAttachmentPreviewDialog({ target, onClose, onReturnFocus }: PromptAttachmentPreviewDialogProps) {
  const [state, setState] = useState<PreviewState>({ status: "loading" });
  const ownedUrlRef = useRef<string | null>(null);
  const generationRef = useRef(0);

  useEffect(() => {
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    const controller = new AbortController();

    const revokeOwnedUrl = () => {
      if (!ownedUrlRef.current) return;
      URL.revokeObjectURL(ownedUrlRef.current);
      ownedUrlRef.current = null;
    };
    revokeOwnedUrl();

    if (!target) {
      setState({ status: "loading" });
      return () => controller.abort();
    }

    setState({ status: "loading" });
    const load = async (): Promise<void> => {
      const { draft } = target;
      if (draft.existing) {
        const authoritative = await getFile(draft.existing.fileId, { signal: controller.signal });
        if (generationRef.current !== generation || controller.signal.aborted) return;
        if (!resolvedFileIsActive(authoritative)) {
          setState({ status: "removed", name: authoritative.name });
          return;
        }
        const sizeBytes = finiteSize(authoritative.sizeBytes);
        if (sizeBytes === null) throw new Error("The server returned an invalid attachment size.");
        const kind = classifyPromptAttachmentPreview({
          name: authoritative.name,
          mimeType: authoritative.mimeType,
        });
        if (kind === "text-source") {
          const preview = await fetchFileTextPreview(authoritative.id, {
            sizeBytes,
            maxBytes: PROMPT_ATTACHMENT_TEXT_PREVIEW_MAX_BYTES,
            signal: controller.signal,
          });
          if (generationRef.current !== generation || controller.signal.aborted) return;
          setState({
            status: "ready",
            name: authoritative.name,
            mimeType: authoritative.mimeType,
            sizeBytes,
            kind,
            url: null,
            text: preview.text,
            truncated: preview.truncated,
          });
          return;
        }
        setState({
          status: "ready",
          name: authoritative.name,
          mimeType: authoritative.mimeType,
          sizeBytes,
          kind,
          url: kind === "unsupported" ? null : buildStreamUrl(authoritative.id),
          text: null,
          truncated: false,
        });
        return;
      }

      const file = draft.file;
      if (!file) throw new Error("This attachment is no longer available.");
      const kind = classifyPromptAttachmentPreview({ name: file.name, mimeType: file.type || null });
      let url: string | null = null;
      let text: string | null = null;
      let truncated = false;
      if (kind === "image") {
        // Borrowed thumbnail: the composer attachment registry remains its sole owner.
        url = draft.previewUrl;
      } else if (kind === "pdf" || kind === "audio" || kind === "video") {
        url = URL.createObjectURL(file);
        ownedUrlRef.current = url;
      } else if (kind === "text-source") {
        const bytes = new Uint8Array(await file.slice(0, PROMPT_ATTACHMENT_TEXT_PREVIEW_MAX_BYTES).arrayBuffer());
        if (generationRef.current !== generation || controller.signal.aborted) return;
        text = decodeCompleteUtf8(bytes);
        truncated = file.size > PROMPT_ATTACHMENT_TEXT_PREVIEW_MAX_BYTES;
      }
      if (generationRef.current !== generation || controller.signal.aborted) return;
      setState({
        status: "ready",
        name: file.name,
        mimeType: file.type || null,
        sizeBytes: file.size,
        kind,
        url,
        text,
        truncated,
      });
    };

    void load().catch((error: unknown) => {
      if (generationRef.current !== generation || controller.signal.aborted) return;
      setState({ status: "error", message: error instanceof Error ? error.message : "Preview failed." });
    });
    return () => {
      controller.abort();
      generationRef.current += 1;
      revokeOwnedUrl();
    };
  }, [target]);

  const description = useMemo(() => {
    if (state.status === "ready") {
      const type = state.mimeType || "Unknown type";
      return `${type} · ${state.sizeBytes.toLocaleString()} bytes`;
    }
    if (state.status === "removed") return "This attachment was removed.";
    if (state.status === "error") return state.message;
    return "Loading attachment preview.";
  }, [state]);

  const title =
    state.status === "ready" || state.status === "removed" ? state.name : target ? fileName(target.draft) : "";

  return (
    <Dialog
      open={Boolean(target)}
      onOpenChange={(open) => {
        if (open || !target) return;
        const id = target.id;
        onClose();
        window.requestAnimationFrame(() => onReturnFocus?.(id));
      }}
    >
      <DialogContent className="max-h-dvh min-w-0 overflow-hidden sm:max-w-4xl">
        <DialogHeader className="min-w-0 pr-8 text-left">
          <DialogTitle className="min-w-0 truncate text-left">{title}</DialogTitle>
          <DialogDescription className="min-w-0 truncate text-left">{description}</DialogDescription>
        </DialogHeader>
        <div className="flex min-h-56 items-center justify-center overflow-auto rounded-md border border-border bg-muted/30 p-3">
          {state.status === "loading" ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
              <Loader2 className="size-4 animate-spin" />
              Loading preview…
            </div>
          ) : null}
          {state.status === "error" ? (
            <p className="text-sm text-destructive" role="alert">
              {state.message}
            </p>
          ) : null}
          {state.status === "removed" ? (
            <div
              className="flex flex-col items-center gap-2 text-center text-sm text-muted-foreground"
              role="status"
              aria-live="polite"
              aria-atomic="true"
            >
              <FileWarning className="size-6" />
              This attachment has been removed.
            </div>
          ) : null}
          {state.status === "ready" && state.kind === "image" && state.url ? (
            <img src={state.url} alt={state.name} className="max-h-96 max-w-full object-contain" />
          ) : null}
          {state.status === "ready" && state.kind === "pdf" && state.url ? (
            <iframe src={state.url} title={`Preview ${state.name}`} className="h-96 w-full rounded-sm bg-background" />
          ) : null}
          {state.status === "ready" && state.kind === "audio" && state.url ? (
            <audio src={state.url} controls className="w-full">
              <track kind="captions" />
            </audio>
          ) : null}
          {state.status === "ready" && state.kind === "video" && state.url ? (
            <video src={state.url} controls className="max-h-96 max-w-full">
              <track kind="captions" />
            </video>
          ) : null}
          {state.status === "ready" && state.kind === "text-source" ? (
            <div className="w-full">
              <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-sm bg-background p-3 font-mono text-xs text-foreground">
                {state.text ?? ""}
              </pre>
              {state.truncated ? (
                <p className="mt-2 text-xs text-muted-foreground" role="status">
                  Preview truncated
                </p>
              ) : null}
            </div>
          ) : null}
          {state.status === "ready" && state.kind === "unsupported" ? (
            <div className="flex flex-col items-center gap-2 text-center text-sm text-muted-foreground">
              <FileWarning className="size-6" />
              No preview is available for this file type.
            </div>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function ExploreAttachmentPreviewDialog({
  target,
  onClose,
}: {
  target: ComposerExploreAttachment | null;
  onClose: () => void;
}) {
  const imageUrl = target?.preview.poster ?? target?.preview.url ?? null;
  const href = target?.meta.href?.startsWith("/") ? target.meta.href : null;
  const state =
    target?.kind === "app"
      ? target.meta.connected
        ? "Connected"
        : "Needs connecting"
      : target?.kind === "project"
        ? "Remix project"
        : target?.kind === "prompt"
          ? "Prompt"
          : "Skill";
  return (
    <Dialog
      open={Boolean(target)}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-h-dvh min-w-0 overflow-hidden sm:max-w-4xl">
        <DialogHeader className="min-w-0 pr-8 text-left">
          <DialogTitle className="min-w-0 truncate text-left">{target?.title ?? "Preview"}</DialogTitle>
          <DialogDescription className="text-left">{state}</DialogDescription>
        </DialogHeader>
        {target ? (
          <div className="space-y-3 overflow-auto rounded-md border border-border bg-muted/30 p-3">
            {target.kind === "project" && imageUrl ? (
              <img src={imageUrl} alt={target.title} className="max-h-96 w-full object-contain" />
            ) : null}
            {target.meta.description ? (
              <p className="text-sm text-muted-foreground">{target.meta.description}</p>
            ) : null}
            {target.meta.text ? (
              <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-sm bg-background p-3 font-mono text-xs text-foreground">
                {target.meta.text}
              </pre>
            ) : null}
            {href ? (
              <Button asChild variant="outline" size="sm">
                <a href={href}>
                  Open details <ExternalLink className="size-3.5" />
                </a>
              </Button>
            ) : null}
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
