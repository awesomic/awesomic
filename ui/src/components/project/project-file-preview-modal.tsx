import { Maximize2 } from "lucide-react";
import { type KeyboardEvent as ReactKeyboardEvent, Suspense, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { buildDownloadUrl, type ProjectFile } from "@/api/files";
import {
  clearProjectFileSemantics,
  getProjectFileSemantics,
  type ProjectFileSemantics,
} from "@/api/project-file-semantics";
import { PreviewViewportSwitch, VIEWPORT_WIDTHS_PX } from "@/components/canvas/PreviewHeader";
import { MarkdownPreview } from "@/components/canvas/preview-renderers/MarkdownPreview";
import { FileSemanticsControls } from "@/components/consistency/FileSemanticsControls";
import { assetClassLabel, authorityLabel, reusePolicyLabel } from "@/components/consistency/labels";
import { DesignMdEditor } from "@/components/design-md/DesignMdEditor";
import { FontFilePreview } from "@/components/files/FontFilePreview";
import { GeneratedArtifactPreview } from "@/components/files/GeneratedArtifactPreview";
import { HtmlFilePreview } from "@/components/files/HtmlFilePreview";
import { PdfFilePreview } from "@/components/files/PdfFilePreview";
import { ProjectMarkdownPreview } from "@/components/files/ProjectMarkdownPreview";
import { Document } from "@/components/files/preview-molds/Document";
import { Raster } from "@/components/files/preview-molds/Raster";
import { Reference } from "@/components/files/preview-molds/Reference";
import { StreamedMediaPreview } from "@/components/files/StreamedMediaPreview";
import { MOBILE_VIEWPORT_QUERY } from "@/components/ui/use-mobile";
import { useProjectLinkOpener } from "@/hooks/use-project-link-opener";
import { lazyPage } from "@/lib/lazy-page";
import type { ProjectLinkRef } from "@/lib/project-html-asset-ref";

const TextFileEditor = lazyPage(() =>
  import("@/components/files/TextFileEditor").then((m) => ({ default: m.TextFileEditor })),
);

import { ArrowDownTrayIcon, ClockIcon, MonitorIcon, SparklesIcon, TrashIcon, XMarkIcon } from "@/components/icons";
import { Badge, Button, Dialog, DialogContent, DialogTitle, ToggleGroup, ToggleGroupItem } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { MobileBottomBackButton } from "@/components/ui/mobile-bottom-back-button";
import { useMacTrafficLightClearanceVars } from "@/hooks/use-mac-traffic-light-clearance";
import { streamedMediaKind } from "@/lib/audio-preview";
import { isMarkdownProjectFile } from "@/lib/canvas-layout";
import { displayEmail } from "@/lib/display-email";
import { isMonacoTextFile, isPdfProjectFile } from "@/lib/file-text-preview";
import { isStoredFontFile } from "@/lib/font-preview";
import { resolveGeneratedArtifactFullPreviewTarget } from "@/lib/generated-artifact-url";
import { pickPreviewMold } from "@/lib/pick-preview-mold";
import { extractDomain, guessFaviconUrl } from "@/lib/url-metadata";
import { useComposerAttachmentStore } from "@/stores/composer-attachment-store";
import { usePreviewStore } from "@/stores/preview-store";
import { FileVersionHistory } from "./FileVersionHistory";
import { projectFileMirrorNote, StaleMirrorFileAlert } from "./files-mirror-notices";
import {
  formatProjectFileAddedBy,
  formatProjectFileBytes,
  formatProjectFileDate,
  formatProjectFileKind,
  isHtmlFile,
  shortProjectFileId,
} from "./project-file-format";

export interface ProjectFileGenerationRun {
  id: string;
  status: string;
  startedAt: string | null;
  endedAt: string | null;
  parentRunId: string | null;
}

export interface ProjectFileGenerationContext {
  taskId: string | null;
  title: string | null;
  brief: string | null;
  creatorName: string | null;
  creatorEmail: string | null;
  sourceRunId: string | null;
  latestRunId: string | null;
  runs: readonly ProjectFileGenerationRun[];
  loading: boolean;
  error: string | null;
  onRetry: () => void;
}

export interface ProjectFilePreviewModalProps {
  file: ProjectFile | null;
  /** The WHOLE project's files, for HTML previews resolving their asset refs.
   *  Required, not optional: a missing list makes every private ref throw and
   *  replaces the page with an error card (#2001 shape, #2040). */
  files: readonly ProjectFile[];
  generation: ProjectFileGenerationContext | null;
  canEdit: boolean;
  onClose: () => void;
  onOpenTask: (taskId: string) => void;
  onOpenFullPreview?: (taskId: string, sessionId: string, filePath: string) => void;
  onOpenTimeline?: () => void;
  /** When provided + `canEdit`, renders a destructive Delete action in the
   *  header that calls `onDelete(file)` then closes the modal. Preserves the
   *  delete affordance the canvas Drawer used to own. */
  onDelete?: (file: ProjectFile) => void;
  /** "Edit with AI" hook for surfaces with NO live agent composer (the
   *  standalone project Files page): create a chat in `projectId` and navigate
   *  to it. The file is queued into the composer store first, so the new chat's
   *  composer picks it up on mount. When omitted (agent split-view), the live
   *  composer for this project drains the queued attachment in place. */
  onEditWithAINavigate?: (projectId: string) => void;
}

export function ProjectFilePreviewModal({
  file,
  files,
  generation,
  canEdit,
  onClose,
  onOpenTask,
  onOpenFullPreview,
  onOpenTimeline,
  onDelete,
  onEditWithAINavigate,
}: ProjectFilePreviewModalProps) {
  const [mode, setMode] = useState<ProjectFilePreviewMode>("preview");
  const openerRef = useRef<HTMLElement | null>(null);
  const fullscreenTriggerRef = useRef<HTMLButtonElement | null>(null);
  const returningFromFullscreenRef = useRef(false);
  const queueComposerAttachment = useComposerAttachmentStore((s) => s.queue);
  // Fullscreen overlay for visual artifacts (generated pages / HTML) — opens
  // the same preview at full size; Esc / close returns to this modal (and thus
  // the folder it was opened from).
  const [fullscreen, setFullscreen] = useState(false);
  const canShowCode = file ? isFileSourceEditable(file) : false;
  const canShowHistory = Boolean(file?.currentVersionId);
  const activeMode = (mode === "code" && !canShowCode) || (mode === "history" && !canShowHistory) ? "preview" : mode;
  // Fullscreen (device-toggle responsive view) only makes sense for an actual
  // HTML page — generated landings/sites and uploaded .html. NOT images,
  // markdown, or other generated artifacts (which `generated_artifact` covers).
  const canFullscreen = file ? isHtmlFile(file) : false;
  const fullPreviewTarget = file ? resolveGeneratedArtifactFullPreviewTarget(file) : null;
  // A Markdown link to a file opens it here; a folder link shows that folder in Files and closes the preview.
  const openLink = useProjectLinkOpener(file?.projectId ?? "", files, onClose);

  useEffect(() => {
    if (mode === "code" && !canShowCode) setMode("preview");
    if (mode === "history" && !canShowHistory) setMode("preview");
  }, [canShowCode, canShowHistory, mode]);

  // Every newly opened file starts in Preview. This also closes fullscreen so
  // Code/Info and overlay state cannot leak from the previous Quick Look item.
  // biome-ignore lint/correctness/useExhaustiveDependencies: file.id is the intentional reset trigger.
  useEffect(() => {
    setMode("preview");
    setFullscreen(false);
  }, [file?.id]);

  return (
    <>
      {/* While the fullscreen overlay is open the underlying modal Dialog is
          CLOSED (not just visually hidden): a modal Radix Dialog locks
          `pointer-events: none` on <body> and dismisses on any interaction
          outside its content. The fullscreen overlay is portaled to <body>, so
          leaving the Dialog open killed scroll inside the overlay AND made every
          viewport-toggle click dismiss everything. Closing it leaves the
          fullscreen layer as the sole interactive surface; `file` stays set so
          closing fullscreen returns to this modal. */}
      <Dialog open={Boolean(file) && !fullscreen} onOpenChange={(next) => !next && !fullscreen && onClose()}>
        {file && (
          <DialogContent
            showCloseButton={false}
            aria-describedby={undefined}
            // `!flex` forces flex over the Mira `cn-dialog-content` default of
            // `display:grid`, whose single auto-track grows to the header's
            // max-content (long filename + button row) and pushes the actions
            // outside the popup. Flex + `min-w-0` lets the title truncate and
            // keeps the actions inside the box at any width.
            className="!flex h-app-screen w-full !max-w-6xl flex-col gap-0 overflow-hidden rounded-none border-border bg-background p-0 sm:h-5/6 sm:!max-w-6xl sm:rounded-xl"
            onOpenAutoFocus={(event) => {
              if (returningFromFullscreenRef.current) {
                returningFromFullscreenRef.current = false;
                event.preventDefault();
                window.requestAnimationFrame(() => fullscreenTriggerRef.current?.focus());
                return;
              }
              const activeElement = document.activeElement;
              openerRef.current = activeElement instanceof HTMLElement ? activeElement : null;
            }}
            onCloseAutoFocus={(event) => {
              if (fullscreen) {
                event.preventDefault();
                return;
              }
              const opener = openerRef.current;
              if (!opener?.isConnected) return;
              event.preventDefault();
              opener.focus();
            }}
          >
            <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-0">
              <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 bg-background px-3 pb-2 pt-[calc(var(--app-inset-top)+0.125rem)] sm:pt-0.5">
                <DialogTitle className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                  {file.name}
                </DialogTitle>
                <div className="flex max-w-full shrink-0 flex-wrap items-center justify-end gap-2">
                  <ToggleGroup
                    type="single"
                    value={activeMode}
                    onValueChange={(next) => next && setMode(next as ProjectFilePreviewMode)}
                    variant="outline"
                    spacing={0}
                    aria-label="Preview mode"
                  >
                    <ToggleGroupItem value="preview">Preview</ToggleGroupItem>
                    {canShowCode && (
                      <ToggleGroupItem value="code" className="border-l-0!">
                        Code
                      </ToggleGroupItem>
                    )}
                    <ToggleGroupItem value="info" className="border-l-0!">
                      Info
                    </ToggleGroupItem>
                    {canShowHistory && (
                      <ToggleGroupItem value="history" className="border-l-0!">
                        File history
                      </ToggleGroupItem>
                    )}
                  </ToggleGroup>
                  {canFullscreen && (
                    <Button
                      ref={fullscreenTriggerRef}
                      variant="outline"
                      size="default"
                      onClick={() => {
                        returningFromFullscreenRef.current = true;
                        setFullscreen(true);
                      }}
                    >
                      <Maximize2 className="size-3.5" />
                      Fullscreen
                    </Button>
                  )}
                  {onOpenFullPreview && fullPreviewTarget && (
                    <Button
                      variant="outline"
                      size="default"
                      onClick={() => {
                        onClose();
                        onOpenFullPreview(
                          fullPreviewTarget.taskId,
                          fullPreviewTarget.sessionId,
                          fullPreviewTarget.filePath,
                        );
                      }}
                    >
                      <MonitorIcon className="size-3.5" />
                      Open in Preview
                    </Button>
                  )}
                  {onOpenTimeline && (
                    <Button
                      variant="outline"
                      size="default"
                      onClick={() => {
                        onClose();
                        onOpenTimeline();
                      }}
                    >
                      Open timeline
                    </Button>
                  )}
                  {canEdit && (
                    <Button
                      variant="outline"
                      size="default"
                      onClick={() => {
                        queueComposerAttachment({
                          projectId: file.projectId,
                          fileId: file.id,
                          name: file.name,
                          mimeType: file.mimeType,
                          isImage: file.mimeType?.startsWith("image/") ?? false,
                        });
                        onEditWithAINavigate?.(file.projectId);
                        onClose();
                      }}
                    >
                      <SparklesIcon className="size-3.5" />
                      Edit with AI
                    </Button>
                  )}
                  {file.storagePath && (
                    <Button asChild variant="outline" size="default">
                      <a href={buildDownloadUrl(file.id)} download={file.name}>
                        <ArrowDownTrayIcon className="size-3.5" />
                        Download
                      </a>
                    </Button>
                  )}
                  {onDelete && canEdit && (
                    <Button
                      variant="outline"
                      size="default"
                      className="text-destructive hover:text-destructive"
                      onClick={() => {
                        onDelete(file);
                        onClose();
                      }}
                    >
                      <TrashIcon className="size-3.5" />
                      Delete
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label="Close preview"
                    onClick={onClose}
                    className="hidden sm:inline-flex"
                  >
                    <XMarkIcon className="size-4" />
                  </Button>
                </div>
              </header>
              {projectFileMirrorNote(file) && (
                <div className="shrink-0 px-3 pb-2">
                  <StaleMirrorFileAlert file={file} />
                </div>
              )}
              <div className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto bg-background p-2">
                {activeMode === "preview" || activeMode === "code" ? (
                  activeMode === "code" ? (
                    <Suspense fallback={<div className="p-3 text-xs text-muted-foreground">Loading editor…</div>}>
                      <TextFileEditor file={file} canEdit={canEdit} className="h-full min-h-0 rounded-none border-0" />
                    </Suspense>
                  ) : (
                    <PreviewBody
                      file={file}
                      files={files}
                      canEdit={canEdit}
                      modalPreview
                      onOpenLink={openLink}
                      className="h-full min-h-0 rounded-none border-0"
                    />
                  )
                ) : activeMode === "history" ? (
                  <FileVersionHistory fileId={file.id} requested />
                ) : activeMode === "brand" ? (
                  <div className="p-3">
                    <BrandTab fileId={file.id} canEdit={canEdit} />
                  </div>
                ) : (
                  <div className="p-3">
                    <FileInfoDetails file={file} />
                    <GenerationDetails file={file} generation={generation} onOpenTask={onOpenTask} />
                  </div>
                )}
              </div>
              <MobileBottomBackButton label="Back to files" ariaLabel="Back from preview" onClick={onClose} />
            </div>
          </DialogContent>
        )}
      </Dialog>
      {fullscreen && file && (
        <FilePreviewFullscreen file={file} files={files} onOpenLink={openLink} onClose={() => setFullscreen(false)} />
      )}
    </>
  );
}

/**
 * Fullscreen overlay for generated artifacts / HTML pages. Mirrors the chat
 * preview's `PreviewFullscreenOverlay`: a plain fixed layer (NOT a nested Radix
 * Dialog — stacking a second modal Dialog over the preview modal made both
 * dismiss together) with the shared device-viewport switch + width clamp
 * (PreviewViewportSwitch + VIEWPORT_WIDTHS_PX, driven by preview-store), so
 * toggling desktop/tablet/mobile behaves exactly like the agent preview. The
 * content is the file-based interactive artifact rendered at the clamped width.
 */
function FilePreviewFullscreen({
  file,
  files,
  onOpenLink,
  onClose,
}: {
  file: ProjectFile;
  /** The WHOLE project's files, for HTML previews resolving their asset refs.
   *  Required, not optional: a missing list makes every private ref throw and
   *  replaces the page with an error card (#2001 shape, #2040). */
  files: readonly ProjectFile[];
  /** Opens a project file or folder the page links to, as the window it came from does. */
  onOpenLink: (target: ProjectLinkRef) => void;
  onClose: () => void;
}) {
  const viewport = usePreviewStore((s) => s.viewport);
  const clampWidth = VIEWPORT_WIDTHS_PX[viewport];
  const macTrafficLightClearance = useMacTrafficLightClearanceVars();
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const mobileBackRef = useRef<HTMLButtonElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  const trapFocus = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Tab") return;
    const focusable = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>(
        'button:not([disabled]), a[href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    ).filter((element) => element.offsetParent !== null);
    const first = focusable[0];
    const last = focusable.at(-1);
    if (!first || !last) return;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  useEffect(() => {
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const initialControl = window.matchMedia(MOBILE_VIEWPORT_QUERY).matches
      ? mobileBackRef.current
      : closeButtonRef.current;
    let focusFrame = 0;
    const settleFrame = window.requestAnimationFrame(() => {
      focusFrame = window.requestAnimationFrame(() => initialControl?.focus());
    });
    return () => {
      window.cancelAnimationFrame(settleFrame);
      window.cancelAnimationFrame(focusFrame);
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
      openerRef.current?.focus();
    };
  }, [onClose]);

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Preview fullscreen"
      style={macTrafficLightClearance}
      className="app-region-no-drag fixed inset-0 z-[60] flex flex-col bg-background"
      onKeyDown={trapFocus}
    >
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-border bg-background pr-3 pl-[max(0.75rem,var(--mac-traffic-light-clearance,0px))] pb-2 pt-[calc(var(--app-inset-top)+0.5rem)] sm:py-2">
        <div className="min-w-0 truncate text-sm font-medium text-foreground">{file.name}</div>
        <div className="flex shrink-0 items-center gap-2">
          <PreviewViewportSwitch />
          <Button
            ref={closeButtonRef}
            variant="ghost"
            size="icon-sm"
            aria-label="Close fullscreen"
            onClick={onClose}
            className="hidden sm:inline-flex"
          >
            <XMarkIcon className="size-4" />
          </Button>
        </div>
      </header>
      <div className="flex min-h-0 flex-1 justify-center bg-muted/30 p-3">
        <div className="h-full w-full" style={clampWidth !== null ? { maxWidth: `${clampWidth}px` } : undefined}>
          <GeneratedArtifactPreview
            file={file}
            assetFiles={files}
            interactive
            fitMode="fill"
            showImageChrome={false}
            onOpenLink={onOpenLink}
            className="h-full w-full rounded-md border border-border bg-background shadow-soft"
          />
        </div>
      </div>
      <MobileBottomBackButton
        ref={mobileBackRef}
        label="Back to file details"
        ariaLabel="Back from fullscreen preview"
        onClick={onClose}
      />
    </div>,
    document.body,
  );
}

type ProjectFilePreviewMode = "preview" | "code" | "info" | "history" | "brand";

/**
 * Brand-classification editor for an existing file. Loads the current
 * `project_file_semantics` row (or null) and renders FileSemanticsControls
 * — which on save PUTs to `/project-files/:id/semantics` and flips
 * `classified_by` to "user". A "Reset to heuristic" button DELETEs the
 * row, letting the next read fall back to folder heuristic.
 */
function BrandTab({ fileId, canEdit }: { fileId: string; canEdit: boolean }) {
  const [semantics, setSemantics] = useState<ProjectFileSemantics | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [resetError, setResetError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    getProjectFileSemantics(fileId)
      .then((row) => {
        if (!cancelled) setSemantics(row);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "Failed to load semantics");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [fileId]);

  if (loading) {
    return <p className="text-sm text-muted-foreground">Loading…</p>;
  }
  if (error) {
    return <p className="text-sm text-destructive">Couldn't load classification: {error}</p>;
  }

  // No row yet: show explanatory state + initial pick. FileSemanticsControls
  // requires class/authority/policy props, so default to safe placeholders
  // — when user picks anything, the PUT request creates the row with
  // classified_by='user'.
  const current: ProjectFileSemantics = semantics ?? {
    fileId,
    assetClass: "other",
    authority: "inspiration",
    reusePolicy: "ask_first",
    classifiedBy: "user",
    classifiedAt: new Date().toISOString(),
    metadata: {},
    updatedAt: new Date().toISOString(),
  };

  return (
    <div className="flex flex-col gap-4">
      <header className="flex flex-col gap-1">
        <h3 className="text-sm font-semibold text-foreground">Brand classification</h3>
        <p className="text-xs text-muted-foreground">
          {semantics
            ? `Currently ${assetClassLabel(semantics.assetClass)} · ${authorityLabel(semantics.authority)} · ${reusePolicyLabel(
                semantics.reusePolicy,
              )} · classified by ${semantics.classifiedBy}.`
            : "Not classified yet. Pick the right class so the resolver knows how to use this file."}
        </p>
      </header>

      <FileSemanticsControls
        assetClass={current.assetClass}
        authority={current.authority}
        reusePolicy={current.reusePolicy}
        fileId={fileId}
        disabled={!canEdit}
        onChange={(patch) => {
          // FileSemanticsControls returns AFTER the server confirms; reflect
          // the patch into local state so the header summary updates without
          // a refetch.
          setSemantics((prev) => ({
            ...current,
            ...prev,
            ...patch,
            classifiedBy: "user",
            updatedAt: new Date().toISOString(),
          }));
        }}
      />

      {semantics && semantics.classifiedBy === "user" && canEdit && (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted px-3 py-2 text-xs text-muted-foreground">
            <span>This is a user override. Reset to let folder heuristic re-classify.</span>
            <Button
              variant="ghost"
              size="sm"
              onClick={async () => {
                setResetError(null);
                try {
                  await clearProjectFileSemantics(fileId);
                  const next = await getProjectFileSemantics(fileId);
                  setSemantics(next);
                } catch (err) {
                  setResetError(err instanceof Error ? err.message : "Failed to reset classification");
                }
              }}
            >
              Reset
            </Button>
          </div>
          {resetError && <p className="text-xs text-destructive">{resetError}</p>}
        </div>
      )}
    </div>
  );
}

function FileInfoDetails({ file, className }: { file: ProjectFile; className?: string }) {
  return (
    <dl className={cn("grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs text-muted-foreground", className)}>
      <dt className="text-muted-foreground">Added by</dt>
      <dd>{formatProjectFileAddedBy(file)}</dd>
      <dt className="text-muted-foreground">Folder</dt>
      <dd>{file.parentFolderId ? "Nested" : "Project root"}</dd>
      <dt className="text-muted-foreground">Kind</dt>
      <dd>{formatProjectFileKind(file)}</dd>
      <dt className="text-muted-foreground">Size</dt>
      <dd>{formatProjectFileBytes(file.sizeBytes)}</dd>
      <dt className="text-muted-foreground">Modified</dt>
      <dd>{new Date(file.updatedAt).toLocaleString()}</dd>
      {file.purpose && (
        <>
          <dt className="text-muted-foreground">Purpose</dt>
          <dd>{file.purpose}</dd>
        </>
      )}
    </dl>
  );
}

function GenerationDetails({
  file,
  generation,
  onOpenTask,
}: {
  file: ProjectFile;
  generation: ProjectFileGenerationContext | null;
  onOpenTask: (taskId: string) => void;
}) {
  if (file.kind !== "generated_artifact" && !file.sourceRunId) return null;
  const runs = [...(generation?.runs ?? [])].sort((a, b) => {
    const aTime = a.startedAt ?? a.endedAt ?? "";
    const bTime = b.startedAt ?? b.endedAt ?? "";
    return bTime.localeCompare(aTime);
  });
  const taskLabel = generation?.title ?? generation?.brief ?? file.sourceTaskTitle ?? file.sourceTaskBrief ?? null;
  const creator =
    generation?.creatorName ??
    displayEmail(generation?.creatorEmail) ??
    file.sourceTaskCreatedByName ??
    displayEmail(file.sourceTaskCreatedByEmail);
  const latestRunId = generation?.latestRunId ?? runs[0]?.id ?? null;
  const taskId = generation?.taskId ?? file.sourceTaskId ?? null;

  return (
    <section className="mt-3 border-t border-border pt-3">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Generation</h3>
        {taskId && (
          <Button variant="secondary" size="sm" onClick={() => onOpenTask(taskId)} className="h-7 px-2">
            <MonitorIcon className="mr-2 size-3.5" />
            Open latest
          </Button>
        )}
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <dt className="text-muted-foreground">Created by</dt>
        <dd>{creator ?? "Awesomic generation"}</dd>
        {taskLabel && (
          <>
            <dt className="text-muted-foreground">Chat</dt>
            <dd className="truncate">{taskLabel}</dd>
          </>
        )}
        {file.sourceRunId && (
          <>
            <dt className="text-muted-foreground">File run</dt>
            <dd className="font-mono text-muted-foreground">{shortProjectFileId(file.sourceRunId)}</dd>
          </>
        )}
        {latestRunId && (
          <>
            <dt className="text-muted-foreground">Latest run</dt>
            <dd className="font-mono text-muted-foreground">{shortProjectFileId(latestRunId)}</dd>
          </>
        )}
      </dl>
      {generation?.loading ? (
        <p className="mt-3 text-xs text-muted-foreground">Loading run history...</p>
      ) : generation?.error ? (
        <div className="mt-3 rounded-md border border-destructive/40 bg-destructive/10 p-2 text-xs text-destructive">
          Couldn't load run history.{" "}
          <Button variant="ghost" size="sm" className="h-auto p-0 underline" onClick={generation.onRetry}>
            Retry
          </Button>
        </div>
      ) : runs.length > 0 ? (
        <div className="mt-3">
          <div className="mb-1 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            <ClockIcon className="size-3.5" />
            Runs
          </div>
          <ul className="flex flex-col gap-1">
            {runs.map((run) => (
              <li key={run.id}>
                <button
                  type="button"
                  disabled={!taskId}
                  onClick={() => taskId && onOpenTask(taskId)}
                  className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground disabled:cursor-default disabled:hover:bg-transparent"
                >
                  <span className="font-mono">{shortProjectFileId(run.id)}</span>
                  <Badge
                    variant={run.id === latestRunId ? "default" : "secondary"}
                    className="px-1.5 py-0 text-[0.65rem]"
                  >
                    {run.status}
                  </Badge>
                  {run.id === file.sourceRunId && (
                    <Badge variant="secondary" className="px-1.5 py-0 text-[0.65rem]">
                      file
                    </Badge>
                  )}
                  <span className="ml-auto shrink-0 text-muted-foreground">
                    {formatProjectFileDate(run.startedAt ?? run.endedAt ?? "")}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

function isFileSourceEditable(file: ProjectFile): boolean {
  if (!file.storagePath || file.kind === "generated_artifact" || file.kind === "design_md") return false;
  return isHtmlFile(file) || isMonacoTextFile(file);
}

function isGeneratedTextLikeFile(file: ProjectFile): boolean {
  if (file.kind !== "generated_artifact" || !file.storagePath) return false;
  const mime = (file.mimeType ?? "").toLowerCase();
  const name = file.name.toLowerCase();
  return (
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/ld+json" ||
    mime === "application/javascript" ||
    mime === "application/typescript" ||
    name.endsWith(".json") ||
    name.endsWith(".jsonl") ||
    name.endsWith(".txt") ||
    name.endsWith(".md") ||
    name.endsWith(".markdown")
  );
}

function isGeneratedPdfFile(file: ProjectFile): boolean {
  if (file.kind !== "generated_artifact" || !file.storagePath) return false;
  const mime = (file.mimeType ?? "").toLowerCase().split(";")[0]?.trim() ?? "";
  return mime === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
}

function PreviewBody({
  file,
  files,
  canEdit,
  modalPreview = false,
  className,
  onOpenLink,
}: {
  file: ProjectFile;
  /** The WHOLE project's files, for HTML previews resolving their asset refs.
   *  Required, not optional: a missing list makes every private ref throw and
   *  replaces the page with an error card (#2001 shape, #2040). */
  files: readonly ProjectFile[];
  canEdit: boolean;
  modalPreview?: boolean;
  className?: string;
  onOpenLink?: (target: ProjectLinkRef) => void;
}) {
  if (file.kind === "design_md") {
    return <DesignMdEditor projectId={file.projectId} canEdit={canEdit} className={cn("h-full min-h-96", className)} />;
  }
  if (isMarkdownProjectFile(file)) {
    const workspaceTarget = resolveGeneratedArtifactFullPreviewTarget(file);
    if (file.kind === "generated_artifact" && workspaceTarget) {
      return (
        <div className={cn("h-full min-h-96", className)}>
          <MarkdownPreview
            sessionId={workspaceTarget.sessionId}
            path={workspaceTarget.filePath}
            canEdit={canEdit}
            projectId={file.projectId}
            onOpenLink={onOpenLink}
            loadErrorFallback={
              <ProjectMarkdownPreview
                file={file}
                files={files}
                onOpenLink={onOpenLink}
                className={cn("h-full min-h-96", className)}
              />
            }
          />
        </div>
      );
    }
    return (
      <ProjectMarkdownPreview
        file={file}
        files={files}
        onOpenLink={onOpenLink}
        className={cn("h-full min-h-96", className)}
      />
    );
  }
  if (isGeneratedPdfFile(file)) {
    return <PdfFilePreview file={file} className={cn("h-full min-h-96", className)} />;
  }
  if (isGeneratedTextLikeFile(file) && !isHtmlFile(file)) {
    return (
      <Suspense fallback={<div className="p-3 text-xs text-muted-foreground">Loading editor…</div>}>
        <TextFileEditor file={file} canEdit={false} className={cn("h-full min-h-96", className)} />
      </Suspense>
    );
  }
  if (file.kind === "generated_artifact") {
    // Scale the whole page to the modal width (auto-height) and let the modal
    // body scroll it vertically, instead of cropping it to fill the box (§27
    // review). Rendered as a direct child so it measures the modal width.
    return (
      <GeneratedArtifactPreview
        file={file}
        assetFiles={files}
        desktopViewport
        fitMode="auto-height"
        showImageChrome={!modalPreview}
        onOpenLink={onOpenLink}
        className={cn("rounded-none border-0", className)}
      />
    );
  }
  if (isHtmlFile(file) && file.storagePath) {
    return (
      <HtmlFilePreview
        file={file}
        assetFiles={files}
        interactive
        showCaption={!modalPreview}
        onOpenLink={onOpenLink}
        className={cn("h-full min-h-96", className)}
      />
    );
  }
  if (isStoredFontFile(file)) {
    return <FontFilePreview file={file} className={cn("h-full min-h-96", className)} />;
  }
  if (isPdfProjectFile(file)) {
    return <PdfFilePreview file={file} className={cn("h-full min-h-96", className)} />;
  }
  if (streamedMediaKind(file) && file.storagePath) {
    return (
      <StreamedMediaPreview
        file={file}
        showChrome={false}
        className={cn("h-full min-h-96 rounded-none border-0", className)}
      />
    );
  }
  if (isMonacoTextFile(file)) {
    return (
      <Suspense fallback={<div className="p-3 text-xs text-muted-foreground">Loading editor…</div>}>
        <TextFileEditor file={file} canEdit={false} className={cn("h-full min-h-96", className)} />
      </Suspense>
    );
  }
  const mold = pickPreviewMold(file);
  if (mold === "reference" && file.externalUrl) {
    const og = (file.metadata as { og?: { title?: string; image?: string; favicon?: string } } | null)?.og ?? null;
    return (
      <Reference
        url={file.externalUrl}
        title={og?.title ?? file.name}
        domain={extractDomain(file.externalUrl)}
        faviconUrl={og?.favicon ?? guessFaviconUrl(file.externalUrl)}
        ogImageUrl={og?.image ?? null}
      />
    );
  }
  if (mold === "raster" && file.storagePath) {
    return (
      <Raster
        src={buildDownloadUrl(file.id)}
        alt={file.name}
        {...(!modalPreview ? { filename: file.name } : {})}
        fit="contain"
        showTint={!modalPreview}
        hoverShadow={!modalPreview}
        className={cn("h-full", className)}
      />
    );
  }
  return (
    <div className={cn("flex h-full items-center justify-center bg-background p-6", className)}>
      <Document
        name={file.name}
        meta={<span>{formatProjectFileBytes(file.sizeBytes)}</span>}
        className="max-h-full max-w-md"
      />
    </div>
  );
}
