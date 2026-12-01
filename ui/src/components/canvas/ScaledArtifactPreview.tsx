import {
  type ReactElement,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { WriteFileResponse } from "@/api/cwd-files";
import type { PreviewVersionSource } from "@/api/file-versions";
import { ArtifactPreview } from "@/components/canvas/ArtifactPreview";
import { PhoneScreenHint } from "@/components/canvas/PhoneScreenHint";
import { ScaledBox } from "@/components/canvas/ScaledBox";
import { CommentOverlay } from "@/components/comments/CommentOverlay";
import type { PreviewCommentConfig } from "@/components/comments/MarkdownCommentLayer";
import { EditOverlay } from "@/components/editor/EditOverlay";
import { cn } from "@/components/ui/cn";
import { usePreviewDocumentReport } from "@/hooks/use-preview-document-report";
import { usePreviewFileViewport } from "@/hooks/use-preview-file-viewport";
import {
  buildPreparedPreviewDocumentIdentity,
  isPreparedPreviewDocumentInteractive,
  type PreparedPreviewDocumentCache,
} from "@/lib/prepared-preview-document-cache";
import {
  framedPreviewScale,
  isPhoneLikeDocumentWidth,
  resolveNarrowPreviewDocument,
  resolvePreviewContentHeight,
} from "@/lib/preview-document-width";
import { computePreviewScale, resolvePreviewRenderWidth } from "@/lib/preview-viewport";
import type { ProjectLinkRef } from "@/lib/project-html-asset-ref";
import { computeSlideFit } from "@/lib/single-artboard-fit";
import type { TaskConversationAccessLossHandler } from "@/lib/task-conversation-access-loss";
import { previewFileKey, usePreviewFilePrefsStore } from "@/stores/preview-file-prefs-store";
import { type PreviewSurface, usePreviewStore, type Viewport } from "@/stores/preview-store";

interface EditConfig {
  /** Whether click-to-select is live (edit-mode on). */
  interactive: boolean;
}

interface ScaledArtifactPreviewProps {
  sessionId: string | null;
  legacyArtifact?: { runId: string; phase: string } | null;
  selectedPath: string | null;
  fallbackPath?: string | null;
  iframeRef?: RefObject<HTMLIFrameElement | null>;
  onPreviewPathChange?: (path: string) => void;
  relayArrowKeys?: boolean;
  viewport: Viewport;
  /**
   * Whether to apply fixed-width + scale-to-fit. Only HTML previews (landing,
   * site pages, slides) benefit — they should render at their intended
   * breakpoint and scale down. Images / video / pdf / etc. fill the panel
   * naturally and are rendered unscaled.
   */
  html: boolean;
  /** When set, renders the comment overlay scaled with the iframe (HTML) or comments on passages (Markdown). */
  comment?: PreviewCommentConfig | null;
  /** When set (HTML previews, edit-mode), renders the click-to-select editor
      overlay scaled with the iframe. Mutually exclusive with `comment`. */
  edit?: EditConfig | null;
  /**
   * Fixed slide artboard (CSS px) for presentation slides. When set, the iframe
   * renders at this exact size and is contain-fit + centered in the panel
   * (uniform scale, neutral letterbox/pillarbox bands), so a slide keeps its
   * canonical aspect instead of stretching to the panel. `null`/omitted = not a
   * slide → the landing-page width-fit path is used unchanged.
   */
  slideArtboard?: { width: number; height: number } | null;
  /**
   * Split preview only: render the slide as an inset, rounded card (12px gutter,
   * `rounded-md` to match the filmstrip). Fullscreen passes `false` so the slide
   * fills edge-to-edge for presentation. Ignored for non-slide previews.
   */
  slideFramed?: boolean;
  /** When set, the HTML preview loads a pinned historical version instead of the live file. */
  versionSource?: PreviewVersionSource | null;
  preparedDocumentCache?: PreparedPreviewDocumentCache;
  markdownCanEdit?: boolean;
  onMarkdownSaved?: (result: WriteFileResponse) => void;
  markdownAccessScopeKey?: string | null;
  onMarkdownAccessLoss?: TaskConversationAccessLossHandler;
  /** Opens a project file or folder a previewed Markdown or HTML document links to. */
  onOpenLink?: (target: ProjectLinkRef) => void;
  /** Which mounted preview this is, so the scale readout next to its device switch shows its own scale. */
  surface?: PreviewSurface;
}

/** Split-view gutter around the slide card, in CSS px (matches the design ask). */
const SLIDE_FRAME_INSET = 12;
/** A framed page (Tablet, Mobile, or a narrow Desktop page) starts this far below the panel top. */
const FRAMED_PAGE_TOP = 20;
/** The phone-screen hint is `h-9`; the page frame starts this far below it. */
const PHONE_HINT_HEIGHT = 36;
const PHONE_HINT_GAP = 12;

/**
 * Renders the artifact iframe at a fixed per-viewport CSS width and scales it to
 * fit the panel (`scale = min(1, panelWidth / renderWidth)`), so every viewport
 * sees its intended breakpoint and never upscales past 100%. The comment overlay
 * lives inside the scaled wrapper, so its percentage pins stay aligned and only
 * the click→node mapping needs the scale factor (passed as `zoom`).
 */
export function ScaledArtifactPreview({
  sessionId,
  legacyArtifact,
  selectedPath,
  fallbackPath,
  iframeRef,
  onPreviewPathChange,
  relayArrowKeys = false,
  viewport,
  html,
  comment = null,
  edit = null,
  slideArtboard = null,
  slideFramed = false,
  versionSource = null,
  preparedDocumentCache,
  markdownCanEdit = false,
  onMarkdownSaved,
  markdownAccessScopeKey = null,
  onMarkdownAccessLoss,
  onOpenLink,
  surface = "split",
}: ScaledArtifactPreviewProps): ReactElement {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const ownIframeRef = useRef<HTMLIFrameElement | null>(null);
  const frameRef = iframeRef ?? ownIframeRef;
  const [panel, setPanel] = useState({ width: 0, height: 0, windowWidth: 0 });
  const [renderedDocumentIdentity, setRenderedDocumentIdentity] = useState<string | null>(null);

  const measure = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const windowWidth = window.innerWidth;
    setPanel((prev) =>
      prev.width === rect.width && prev.height === rect.height && prev.windowWidth === windowWidth
        ? prev
        : { width: rect.width, height: rect.height, windowWidth },
    );
  }, []);

  // Synchronous initial measure (before paint) so the scale is correct on the
  // first frame; the observer + window resize handle later panel/drag resizes.
  useLayoutEffect(() => {
    measure();
    const el = containerRef.current;
    if (!el) return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [measure]);

  // HTML always renders the desktop/device layout and scales to fit:
  //  - desktop: render width = max(panel, 1280) → full width on wide panels
  //    (zoom 1, no bars), the desktop layout shrunk-to-fit on narrow ones (split)
  //    instead of reflowing to a tablet breakpoint.
  //  - tablet/mobile: fixed 768/375, framed and centred on the canvas backdrop
  //    (see `framed` below), scaled down only when the panel is narrower.
  // Non-HTML (image / video / pdf / …) fills the panel naturally, unscaled.
  const renderWidth = resolvePreviewRenderWidth(viewport, panel.windowWidth);
  const scale = computePreviewScale(panel.width, renderWidth);
  // Height is panel-height / scale so the scaled iframe exactly fills the panel
  // and the site scrolls internally.
  const renderHeight = scale > 0 ? panel.height / scale : panel.height;

  // Slides render on a fixed artboard and contain-fit into the panel (uniform
  // scale, upscaling allowed), so they keep their canonical aspect instead of
  // stretching. The overlay's click→node scale follows the slide zoom. In the
  // split view the slide is an inset card (12px gutter); fullscreen fills the
  // panel edge-to-edge.
  const slideInset = slideArtboard && slideFramed ? SLIDE_FRAME_INSET : 0;
  const slideFit = slideArtboard
    ? computeSlideFit(
        panel.width - slideInset * 2,
        panel.height - slideInset * 2,
        slideArtboard.width,
        slideArtboard.height,
      )
    : null;
  const requestedPath = selectedPath ?? fallbackPath;
  const requestedDocumentIdentity = useMemo(
    () =>
      html && sessionId && requestedPath
        ? buildPreparedPreviewDocumentIdentity(sessionId, requestedPath, versionSource)
        : null,
    [html, requestedPath, sessionId, versionSource],
  );
  const fileKey = html && sessionId && requestedPath ? previewFileKey(sessionId, requestedPath) : null;
  usePreviewFileViewport(fileKey);

  // A page is framed on the canvas backdrop: at the device width in Tablet and
  // Mobile, and at its own width in any mode whose render width is wider than
  // the page itself (a phone screen in Desktop or Tablet) — instead of shrinking
  // the whole render width into the panel or showing the page's background
  // beside it. The frame ends where a short page ends, so the page's
  // own background below its content is never shown; a taller page fills the
  // panel and scrolls inside the frame.
  const report = usePreviewDocumentReport({
    iframeRef: frameRef,
    enabled: html && !slideArtboard,
    documentIdentity: requestedDocumentIdentity,
  });
  const narrow = report ? resolveNarrowPreviewDocument({ ...report, renderWidth }) : null;
  const framed =
    !html || slideArtboard
      ? null
      : narrow
        ? {
            width: narrow.width,
            layoutWidth: narrow.renderAtWidth ? narrow.width : renderWidth,
            contentHeight: narrow.height,
          }
        : viewport !== "desktop"
          ? { width: renderWidth, layoutWidth: renderWidth, contentHeight: resolvePreviewContentHeight(report) }
          : null;
  const phoneHintDismissed = usePreviewFilePrefsStore((s) =>
    fileKey === null ? false : s.dismissedPhoneHintByFile[fileKey] === true,
  );
  const showPhoneHint =
    narrow !== null &&
    viewport !== "mobile" &&
    fileKey !== null &&
    isPhoneLikeDocumentWidth(narrow.width) &&
    !phoneHintDismissed;
  const frameTop = FRAMED_PAGE_TOP + (showPhoneHint ? PHONE_HINT_HEIGHT + PHONE_HINT_GAP : 0);
  const frameScale = framed ? framedPreviewScale(panel.width, framed.width) : 1;
  const frameFitHeight = Math.max(0, panel.height - frameTop) / frameScale;
  const frameHeight = framed?.contentHeight ? Math.min(frameFitHeight, framed.contentHeight) : frameFitHeight;

  const overlayZoom = slideFit ? slideFit.zoom : framed ? frameScale : scale;
  const setPreviewScale = usePreviewStore((s) => s.setPreviewScale);
  const shownScale = html && panel.width > 0 ? overlayZoom : null;
  useEffect(() => {
    setPreviewScale(surface, shownScale);
  }, [setPreviewScale, shownScale, surface]);
  useEffect(() => () => setPreviewScale(surface, null), [setPreviewScale, surface]);
  const interactionReady = isPreparedPreviewDocumentInteractive(requestedDocumentIdentity, renderedDocumentIdentity);

  const artifact = (
    <ArtifactPreview
      sessionId={sessionId}
      selectedPath={selectedPath}
      relayArrowKeys={relayArrowKeys}
      versionSource={versionSource}
      {...(preparedDocumentCache !== undefined && { preparedDocumentCache })}
      {...(legacyArtifact !== undefined && { legacyArtifact })}
      {...(fallbackPath !== undefined && { fallbackPath })}
      iframeRef={frameRef}
      {...(onPreviewPathChange !== undefined && { onPreviewPathChange })}
      onRenderedDocumentIdentityChange={setRenderedDocumentIdentity}
      markdownCanEdit={markdownCanEdit}
      markdownAccessScopeKey={markdownAccessScopeKey}
      {...(onMarkdownSaved ? { onMarkdownSaved } : {})}
      {...(onMarkdownAccessLoss ? { onMarkdownAccessLoss } : {})}
      {...(onOpenLink ? { onOpenLink } : {})}
      markdownComment={html ? null : comment}
    />
  );

  const overlay = !interactionReady ? null : edit ? (
    <EditOverlay interactive={edit.interactive} zoom={overlayZoom} {...(iframeRef !== undefined && { iframeRef })} />
  ) : comment && html ? (
    <CommentOverlay
      taskId={comment.taskId}
      interactive={comment.interactive}
      targetPath={comment.targetPath}
      artifactVersion={comment.artifactVersion}
      canSendToChat={comment.canSendToChat}
      zoom={overlayZoom}
      {...(comment.keepModeOnSendToChat !== undefined && { keepModeOnSendToChat: comment.keepModeOnSendToChat })}
      {...(iframeRef !== undefined && { iframeRef })}
    />
  ) : null;

  // The container always mounts (so `containerRef` is measured regardless of the
  // branch). `ScaledBox` scales with a transform, never CSS `zoom` (see why
  // there), so the site sees its intended breakpoint on every engine and the
  // overlay's click→node mapping stays `(client − rect) / scale`.
  return (
    <div
      ref={containerRef}
      data-testid="agent-preview-pane"
      className={cn(
        "relative flex h-full w-full items-center justify-center overflow-hidden",
        slideArtboard ? "bg-muted" : "bg-background",
      )}
    >
      {slideArtboard ? (
        // Slide: fixed artboard, uniform-scaled to fit; the panel's spare axis
        // shows neutral letterbox / pillarbox bands (bg-muted). Flex centers the
        // scaled box. The rounded corners live on the un-scaled wrapper so the
        // radius matches the filmstrip (`rounded-md`) instead of scaling with
        // the slide; fullscreen (`slideFramed=false`) stays square/edge-to-edge.
        <ScaledBox
          width={slideArtboard.width}
          height={slideArtboard.height}
          scale={slideFit?.zoom ?? 1}
          className={cn(slideFramed && "rounded-md shadow-sm")}
        >
          {artifact}
          {overlay}
        </ScaledBox>
      ) : framed ? (
        // Framed page on the canvas backdrop. A narrow Desktop page with a
        // declared width lays out at it; a narrow <body> keeps the desktop
        // layout (`layoutWidth`) and is cropped to the body.
        <div className="relative h-full w-full bg-canvas-bg">
          {showPhoneHint && narrow && fileKey !== null && (
            <div className="absolute inset-x-0 z-10 flex justify-center" style={{ top: FRAMED_PAGE_TOP }}>
              <PhoneScreenHint
                width={narrow.width}
                onOpenMobile={() => usePreviewStore.getState().setViewport("mobile")}
                onDismiss={() => usePreviewFilePrefsStore.getState().dismissPhoneHint(fileKey)}
              />
            </div>
          )}
          <div className="absolute inset-x-0 bottom-0 flex items-start justify-center" style={{ top: frameTop }}>
            <ScaledBox
              width={framed.width}
              height={frameHeight}
              scale={frameScale}
              className="bg-background shadow-md ring-1 ring-border"
            >
              <div className="relative h-full" style={{ width: `${framed.layoutWidth}px` }}>
                {artifact}
                {overlay}
              </div>
            </ScaledBox>
          </div>
        </div>
      ) : html ? (
        <ScaledBox width={renderWidth} height={renderHeight} scale={scale}>
          {artifact}
          {overlay}
        </ScaledBox>
      ) : (
        <div className="relative h-full w-full">
          {artifact}
          {overlay}
        </div>
      )}
    </div>
  );
}
