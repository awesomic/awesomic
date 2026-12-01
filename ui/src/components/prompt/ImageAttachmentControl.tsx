import {
  BookOpen,
  CircleAlert,
  CircleDashed,
  FileText,
  ImageIcon,
  Loader2,
  MessageSquareText,
  Pencil,
  Plus,
  RotateCcw,
  X,
} from "lucide-react";
import { type ReactElement, useCallback, useEffect, useRef, useState } from "react";
import type { ComposerExploreAttachment } from "../../stores/composer-attachment-store";
import { uuid } from "../../utils/uuid";
import { AppLogo } from "../apps/AppLogo";
import { ImageAnnotationDialog } from "../chat/ImageAnnotationDialog";
import { Button, Tooltip, TooltipContent, TooltipTrigger } from "../ui";
import { PromptAttachmentPreviewDialog, type PromptAttachmentPreviewTarget } from "./PromptAttachmentPreviewDialog";
import { PromptAttachmentStatusAnnouncer } from "./PromptAttachmentStatusAnnouncer";
import type { PromptAttachmentUploadState } from "./use-prompt-attachment-uploads";

export interface ImageAttachmentSeed {
  id: string;
  file: File;
  /** Optional binary alpha mask paired with the source — used when the
   *  seed originated from an in-chat annotation. */
  maskFile?: File | null;
}

export interface PromptAttachmentDraft {
  id: string;
  /** Present for a fresh OS upload (started as soon as the draft is attached).
   *  Absent for an `existing` project-file reference. */
  file?: File;
  previewUrl: string | null;
  /**
   * Binary alpha mask the user drew in the annotation dialog. When present,
   * The prompt attachment uploader persists it alongside the source so
   * edit_image can call the model with mask_url for region-locked inpainting.
   */
  maskFile?: File | null;
  /**
   * Set when the draft references an ALREADY-UPLOADED project file ("Edit with
   * AI"). AgentPromptBar skips upload and sends this fileId directly. No File
   * object, so no annotation/mask.
   */
  existing?: {
    fileId: string;
    name: string;
    mimeType: string | null;
    isImage: boolean;
  };
  /**
   * Privacy boundary for text converted from a long paste. Deferred drafts are
   * kept entirely in memory until the composer starts a Send transaction.
   * Picker, drop, clipboard-file, Figma, and existing-file drafts remain eager.
   */
  deferred?: boolean;
  /** Material draft edits (currently region masks) invalidate send checkpoints. */
  revision?: number;
}

export type ImageAttachmentDraft = PromptAttachmentDraft;

const ACCEPTED_CLIPBOARD_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
const previewTriggersByAttachmentId = new Map<string, Set<HTMLButtonElement>>();
const attachmentAtomClass =
  "inline-flex max-w-full items-center gap-1.5 rounded-md border border-border bg-background py-1 pr-1 pl-1.5 text-xs text-muted-foreground";

function isSupportedClipboardImage(file: File | null): file is File {
  return Boolean(file && ACCEPTED_CLIPBOARD_IMAGE_TYPES.has(file.type));
}

export function getClipboardImageFile(clipboardData: DataTransfer | null): File | null {
  if (!clipboardData) return null;
  const { items, files } = clipboardData;
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (!item || item.kind !== "file" || !ACCEPTED_CLIPBOARD_IMAGE_TYPES.has(item.type)) continue;
    const file = item.getAsFile();
    if (isSupportedClipboardImage(file)) return file;
  }
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index] ?? null;
    if (isSupportedClipboardImage(file)) return file;
  }
  return null;
}

/**
 * Every file on the clipboard, regardless of type — backs paste-to-attach for
 * arbitrary files (not just images). Prefers `items` (where a paste exposes
 * file entries) and falls back to `files` when items are unavailable.
 */
export function getClipboardFiles(clipboardData: DataTransfer | null): File[] {
  if (!clipboardData) return [];
  const { items, files } = clipboardData;
  const collected: File[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (!item || item.kind !== "file") continue;
    const file = item.getAsFile();
    if (file) collected.push(file);
  }
  if (collected.length === 0) {
    for (let index = 0; index < files.length; index += 1) {
      const file = files[index] ?? null;
      if (file) collected.push(file);
    }
  }
  return collected;
}

interface ImageAttachmentControlProps {
  drafts: PromptAttachmentDraft[];
  disabled?: boolean;
  uploadStates?: Record<string, PromptAttachmentUploadState>;
  onRetryUpload?: (id: string) => void;
  onDraftsChange: (drafts: PromptAttachmentDraft[]) => void;
}

function isImageFile(file: File): boolean {
  return file.type.startsWith("image/");
}

function makeDraft(file: File): PromptAttachmentDraft {
  return {
    id: uuid(),
    file,
    previewUrl: isImageFile(file) ? URL.createObjectURL(file) : null,
    maskFile: null,
  };
}

export function createImageAttachmentDraft(file: File): PromptAttachmentDraft {
  return makeDraft(file);
}

/** Draft that references an already-uploaded project file (no re-upload). */
export function createExistingFileDraft(input: {
  id: string;
  fileId: string;
  name: string;
  mimeType: string | null;
  isImage: boolean;
}): PromptAttachmentDraft {
  return {
    id: input.id,
    previewUrl: null,
    existing: {
      fileId: input.fileId,
      name: input.name,
      mimeType: input.mimeType,
      isImage: input.isImage,
    },
  };
}

export function ImageAttachmentButton({
  drafts,
  disabled = false,
  onDraftsChange,
}: ImageAttachmentControlProps): ReactElement {
  const inputRef = useRef<HTMLInputElement | null>(null);

  const addDrafts = useCallback(
    (files: FileList | null) => {
      const nextFiles = files ? Array.from(files) : [];
      if (nextFiles.length > 0) onDraftsChange([...drafts, ...nextFiles.map(makeDraft)]);
      if (inputRef.current) inputRef.current.value = "";
    },
    [drafts, onDraftsChange],
  );

  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant={drafts.length > 0 ? "secondary" : "ghost"}
            size="icon-sm"
            disabled={disabled}
            onClick={() => inputRef.current?.click()}
            aria-label="Add files"
            className="h-9 min-h-9 w-9 min-w-9"
          >
            <Plus className="size-3.5" />
          </Button>
        </TooltipTrigger>
        <TooltipContent>Add files</TooltipContent>
      </Tooltip>
      <input
        ref={inputRef}
        type="file"
        multiple
        className="sr-only"
        onChange={(event) => addDrafts(event.target.files)}
      />
    </>
  );
}

interface PromptAttachmentAtomProps {
  draft: PromptAttachmentDraft;
  disabled?: boolean;
  uploadState?: PromptAttachmentUploadState;
  onRetryUpload?: (id: string) => void;
  onRemove: (id: string) => void;
  onAnnotate?: (id: string) => void;
  onPreview: (target: PromptAttachmentPreviewTarget) => void;
}

export function focusPromptAttachmentPreviewTrigger(id: string, fallback: () => void): void {
  const trigger = [...(previewTriggersByAttachmentId.get(id) ?? [])].find((element) => element.isConnected);
  if (trigger) trigger.focus();
  else fallback();
}

function registerPromptAttachmentPreviewTrigger(id: string, trigger: HTMLButtonElement | null): () => void {
  if (!trigger) return () => {};
  const triggers = previewTriggersByAttachmentId.get(id) ?? new Set<HTMLButtonElement>();
  triggers.add(trigger);
  previewTriggersByAttachmentId.set(id, triggers);
  return () => {
    triggers.delete(trigger);
    if (triggers.size === 0) previewTriggersByAttachmentId.delete(id);
  };
}

function PrivateImageThumbnail({ previewUrl }: { previewUrl: string }): ReactElement {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let active = true;
    setFailed(false);
    const draw = (source: CanvasImageSource, sourceWidth: number, sourceHeight: number) => {
      if (!active) return;
      const context = canvas.getContext("2d");
      if (!context || sourceWidth <= 0 || sourceHeight <= 0) {
        setFailed(true);
        return;
      }
      const scale = Math.max(canvas.width / sourceWidth, canvas.height / sourceHeight);
      const width = sourceWidth * scale;
      const height = sourceHeight * scale;
      context.clearRect(0, 0, canvas.width, canvas.height);
      context.drawImage(source, (canvas.width - width) / 2, (canvas.height - height) / 2, width, height);
    };
    const image = new Image();
    image.onload = () => draw(image, image.naturalWidth, image.naturalHeight);
    image.onerror = () => {
      if (active) setFailed(true);
    };
    image.src = previewUrl;
    if (image.complete) draw(image, image.naturalWidth, image.naturalHeight);
    return () => {
      active = false;
      image.onload = null;
      image.onerror = null;
      image.src = "";
    };
  }, [previewUrl]);

  return failed ? (
    <ImageIcon className="size-3.5 shrink-0" aria-hidden="true" />
  ) : (
    <canvas ref={canvasRef} width={32} height={32} className="size-4 shrink-0 rounded-sm object-cover" />
  );
}

export function PromptAttachmentAtom({
  draft,
  disabled = false,
  uploadState,
  onRetryUpload,
  onRemove,
  onAnnotate,
  onPreview,
}: PromptAttachmentAtomProps): ReactElement {
  const hasMask = Boolean(draft.maskFile);
  const image = Boolean(draft.previewUrl);
  const name = draft.file?.name ?? draft.existing?.name ?? "file";
  const canAnnotate = image && Boolean(draft.file) && Boolean(onAnnotate);
  const previewTriggerCleanupRef = useRef<(() => void) | null>(null);
  const previewTriggerRef = useCallback(
    (trigger: HTMLButtonElement | null) => {
      previewTriggerCleanupRef.current?.();
      previewTriggerCleanupRef.current = registerPromptAttachmentPreviewTrigger(draft.id, trigger);
    },
    [draft.id],
  );
  useEffect(() => () => previewTriggerCleanupRef.current?.(), []);
  const stateLabel =
    uploadState?.status === "deferred"
      ? "waiting to upload"
      : uploadState?.status === "error"
        ? "upload failed"
        : (uploadState?.status ?? (draft.deferred ? "waiting to upload" : "ready"));
  const typeLabel = image || draft.file?.type.startsWith("image/") || draft.existing?.isImage ? "Image" : "File";
  return (
    <span role="group" className={attachmentAtomClass} aria-label={`${typeLabel} attachment ${name}, ${stateLabel}`}>
      <button
        ref={previewTriggerRef}
        type="button"
        disabled={disabled}
        onClick={() => onPreview({ id: draft.id, draft })}
        aria-label={`Preview ${name}`}
        title={name}
        className="inline-flex min-w-0 items-center gap-1.5 rounded-sm text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
      >
        {image ? (
          <PrivateImageThumbnail previewUrl={draft.previewUrl as string} />
        ) : (
          <FileText className="size-3.5 shrink-0" />
        )}
        <span className="min-w-0 truncate" title={name}>
          {name}
        </span>
      </button>
      {uploadState?.status === "uploading" ? (
        <Loader2 className="size-3 shrink-0 animate-spin text-muted-foreground" aria-label={`Uploading ${name}`} />
      ) : null}
      {uploadState?.status === "error" ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <span
              role="img"
              className="inline-flex size-4 shrink-0 items-center justify-center text-destructive"
              aria-label={`Upload failed for ${name}`}
            >
              <CircleAlert className="size-3" />
            </span>
          </TooltipTrigger>
          <TooltipContent>{uploadState.error}</TooltipContent>
        </Tooltip>
      ) : null}
      {hasMask ? <CircleDashed className="size-3 shrink-0 text-primary" aria-label="Mask attached" /> : null}
      {canAnnotate ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              disabled={disabled}
              onClick={() => onAnnotate?.(draft.id)}
              aria-label={hasMask ? "Edit region mask" : "Mark region to edit"}
              className={`inline-flex size-4 shrink-0 items-center justify-center rounded-sm hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 ${hasMask ? "text-primary" : "text-muted-foreground"}`}
            >
              <Pencil className="size-3" />
            </button>
          </TooltipTrigger>
          <TooltipContent>{hasMask ? "Edit region mask" : "Mark region to edit"}</TooltipContent>
        </Tooltip>
      ) : null}
      {/* A refused file type fails the same way every time: offer Remove, not Retry. */}
      {uploadState?.status === "error" && uploadState.retryable !== false && onRetryUpload ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              disabled={disabled}
              onClick={() => onRetryUpload(draft.id)}
              aria-label={`Retry upload for ${name}`}
              className="inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
            >
              <RotateCcw className="size-3" />
            </button>
          </TooltipTrigger>
          <TooltipContent>Retry upload</TooltipContent>
        </Tooltip>
      ) : null}
      <button
        type="button"
        disabled={disabled}
        onClick={() => onRemove(draft.id)}
        aria-label={image ? "Remove attached image" : "Remove attached file"}
        className="inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
      >
        <X className="size-3" />
      </button>
    </span>
  );
}

export function ExploreAttachmentAtom({
  attachment,
  disabled = false,
  onRemove,
  onPreview,
}: {
  attachment: ComposerExploreAttachment;
  disabled?: boolean;
  onRemove?: () => void;
  onPreview?: () => void;
}): ReactElement {
  const connectedSuffix =
    attachment.kind === "app" ? (attachment.meta.connected ? ", connected" : ", needs connecting") : "";
  const label =
    attachment.kind === "project"
      ? `Project ${attachment.title}, remix`
      : `${attachment.kind[0]?.toUpperCase()}${attachment.kind.slice(1)} ${attachment.title}${connectedSuffix}`;
  const poster = attachment.preview.poster ?? attachment.preview.url;
  const leading =
    attachment.kind === "project" && poster ? (
      <PrivateImageThumbnail previewUrl={poster} />
    ) : attachment.kind === "skill" ? (
      <BookOpen className="size-3.5 shrink-0" />
    ) : attachment.kind === "prompt" ? (
      <MessageSquareText className="size-3.5 shrink-0" />
    ) : attachment.kind === "app" ? (
      <AppLogo name={attachment.title} logoUrl={attachment.preview.url ?? ""} size="xs" />
    ) : (
      <ImageIcon className="size-3.5 shrink-0" />
    );
  return (
    <span role="group" className={`${attachmentAtomClass} min-w-0 overflow-hidden`} aria-label={label} title={label}>
      {onPreview ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled}
          onClick={onPreview}
          aria-label={`Preview ${attachment.title}`}
          title={label}
          className="inline-flex min-w-0 max-w-full flex-1 shrink items-center gap-1.5 overflow-hidden rounded-sm text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
        >
          {leading}
          <span className="min-w-0 truncate" title={label}>
            {label}
          </span>
        </Button>
      ) : (
        <span className="inline-flex min-w-0 max-w-full flex-1 shrink items-center gap-1.5 overflow-hidden text-foreground">
          {leading}
          <span className="min-w-0 truncate" title={label}>
            {label}
          </span>
        </span>
      )}
      {onRemove ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          disabled={disabled}
          onClick={onRemove}
          aria-label={`Remove ${attachment.title}`}
          className="inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
        >
          <X className="size-3" />
        </Button>
      ) : null}
    </span>
  );
}

export function ImageAttachmentPreview({
  drafts,
  disabled = false,
  uploadStates = {},
  onRetryUpload,
  onDraftsChange,
}: ImageAttachmentControlProps): ReactElement | null {
  const latestPreviewUrlsRef = useRef<string[]>([]);
  const [annotatingId, setAnnotatingId] = useState<string | null>(null);
  const [previewTarget, setPreviewTarget] = useState<PromptAttachmentPreviewTarget | null>(null);

  useEffect(() => {
    latestPreviewUrlsRef.current = drafts.map((draft) => draft.previewUrl).filter((url): url is string => Boolean(url));
  }, [drafts]);

  useEffect(() => {
    return () => {
      for (const previewUrl of latestPreviewUrlsRef.current) URL.revokeObjectURL(previewUrl);
    };
  }, []);

  const removeDraft = useCallback(
    (id: string) => {
      const draft = drafts.find((item) => item.id === id);
      if (draft?.previewUrl) URL.revokeObjectURL(draft.previewUrl);
      if (previewTarget?.id === id) setPreviewTarget(null);
      onDraftsChange(drafts.filter((item) => item.id !== id));
    },
    [drafts, onDraftsChange, previewTarget?.id],
  );

  const setMask = useCallback(
    (id: string, maskFile: File | null) => {
      onDraftsChange(
        drafts.map((draft) => (draft.id === id ? { ...draft, maskFile, revision: (draft.revision ?? 0) + 1 } : draft)),
      );
    },
    [drafts, onDraftsChange],
  );

  const annotatingDraft = drafts.find((draft) => draft.id === annotatingId) ?? null;

  return (
    <>
      <PromptAttachmentStatusAnnouncer drafts={drafts} uploadStates={uploadStates} />
      {drafts.length > 0 ? (
        <div className="flex max-h-40 min-w-0 flex-wrap gap-1.5 overflow-y-auto">
          {drafts.map((draft) => {
            return (
              <PromptAttachmentAtom
                key={draft.id}
                draft={draft}
                disabled={disabled}
                {...(uploadStates[draft.id] ? { uploadState: uploadStates[draft.id] } : {})}
                {...(onRetryUpload ? { onRetryUpload } : {})}
                onRemove={removeDraft}
                onAnnotate={setAnnotatingId}
                onPreview={setPreviewTarget}
              />
            );
          })}
        </div>
      ) : null}
      <ImageAnnotationDialog
        open={Boolean(annotatingDraft)}
        imageUrl={annotatingDraft?.previewUrl ?? null}
        sourceName={annotatingDraft?.file?.name ?? "image.png"}
        onOpenChange={(open) => {
          if (!open) setAnnotatingId(null);
        }}
        onSave={({ maskFile }) => {
          if (annotatingDraft) setMask(annotatingDraft.id, maskFile);
        }}
      />
      <PromptAttachmentPreviewDialog
        target={previewTarget}
        onClose={() => setPreviewTarget(null)}
        onReturnFocus={(id) => {
          focusPromptAttachmentPreviewTrigger(id, () => {});
        }}
      />
    </>
  );
}

export function ImageAttachmentControl(props: ImageAttachmentControlProps): ReactElement {
  return (
    <>
      <ImageAttachmentButton {...props} />
      <ImageAttachmentPreview {...props} />
    </>
  );
}
