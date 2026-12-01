import { ArrowLeft, RefreshCw, X } from "lucide-react";
import {
  type ReactElement,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
} from "react";
import { createPortal } from "react-dom";
import type { WriteFileResponse } from "@/api/cwd-files";
import type { PreviewVersionSource } from "@/api/file-versions";
import { PreviewCommentToggle } from "@/components/canvas/PreviewCommentToggle";
import { PreviewPageSwitcher } from "@/components/canvas/PreviewPageSwitcher";
import { PreviewViewportToggle } from "@/components/canvas/PreviewViewportToggle";
import { MobileDeckViewer } from "@/components/canvas/preview-mobile/MobileDeckViewer";
import { useIsLandscape } from "@/components/canvas/preview-mobile/use-deck-orientation";
import { ScaledArtifactPreview } from "@/components/canvas/ScaledArtifactPreview";
import { useMobileViewport } from "@/components/project/recents-mobile/use-mobile-viewport";
import { SessionVersionPicker } from "@/components/task/SessionVersionPicker";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  Button,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { MOBILE_SURFACE_TITLE_CLASS } from "@/components/ui/mobile-surface-title";
import { useFinePointer } from "@/hooks/use-fine-pointer";
import { useMacTrafficLightClearanceVars } from "@/hooks/use-mac-traffic-light-clearance";
import { useMobileEdgeSwipeBack } from "@/hooks/use-mobile-edge-swipe-back";
import { usePreviewChromeAutohide } from "@/hooks/use-preview-chrome-autohide";
import type { PreparedPreviewDocumentCache } from "@/lib/prepared-preview-document-cache";
import type { PreviewNavigation, PreviewNavigationEntry } from "@/lib/preview-navigation";
import type { ProjectLinkRef } from "@/lib/project-html-asset-ref";
import { TABLET_TOUCH_TOOLBAR } from "@/lib/tablet-touch";
import type { TaskConversationAccessLossHandler } from "@/lib/task-conversation-access-loss";
import { useCommentStore } from "@/stores/comment-store";
import { usePreviewStore } from "@/stores/preview-store";

/**
 * Layers. Radix popovers, selects, tooltips and dialogs sit on `z-50`, so on the
 * body the overlay stays under them (and above the shell chrome, whose highest
 * layer is the primary rail on `z-45`) — the header's menus open over it with no override of their own.
 * A phone's overlay lives inside its pane's stacking context and keeps its old layer.
 */
const DESKTOP_OVERLAY_LAYER = "z-[46]";
const PHONE_OVERLAY_LAYER = "z-[60]";

interface PreviewFullscreenOverlayProps {
  title: string;
  taskId: string;
  sessionId: string | null;
  legacyArtifact?: { runId: string; phase: string } | null;
  selectedPath: string | null;
  fallbackPath?: string | null;
  iframeRef?: RefObject<HTMLIFrameElement | null>;
  triggerRef: RefObject<HTMLElement | null>;
  navigation?: PreviewNavigation | null;
  /** Fixed slide artboard (CSS px) for a presentation bundle; phones only. */
  slideArtboard?: { width: number; height: number } | null;
  /** Every slide in display order, including a one-slide deck. */
  deckEntries?: readonly PreviewNavigationEntry[];
  /** The deck's phone actions, rendered in this header rather than a bar of their own. */
  deckActions?: ReactNode;
  isHtmlPreview: boolean;
  /** The preview takes comments: an HTML page or a Markdown document. */
  commentable: boolean;
  showVersionHistory?: boolean;
  relayArrowKeys?: boolean;
  shareControl?: ReactNode;
  artifactVersion: number;
  /** False for a project viewer: they can comment but not send comments to the agent. */
  canSendCommentsToChat: boolean;
  onSelectPreviewPath: (path: string) => void;
  projectId: string | null;
  previewFilePath: string | null;
  versionSource: PreviewVersionSource | null;
  onSelectVersion: (source: PreviewVersionSource | null) => void;
  versionsRefreshKey?: number;
  preparedDocumentCache?: PreparedPreviewDocumentCache;
  markdownCanEdit?: boolean;
  onMarkdownSaved?: (result: WriteFileResponse) => void;
  markdownAccessScopeKey?: string | null;
  onMarkdownAccessLoss?: TaskConversationAccessLossHandler;
  /** Opens a project file or folder a previewed Markdown or HTML document links to. */
  onOpenLink?: (target: ProjectLinkRef) => void;
  onClose: () => void;
}

export function PreviewFullscreenOverlay({
  title,
  taskId,
  sessionId,
  legacyArtifact,
  selectedPath,
  fallbackPath,
  iframeRef,
  triggerRef,
  navigation = null,
  slideArtboard = null,
  deckEntries,
  deckActions,
  isHtmlPreview,
  commentable,
  showVersionHistory = true,
  relayArrowKeys = false,
  shareControl,
  artifactVersion,
  canSendCommentsToChat,
  onSelectPreviewPath,
  projectId,
  previewFilePath,
  versionSource,
  onSelectVersion,
  versionsRefreshKey = 0,
  preparedDocumentCache,
  markdownCanEdit = false,
  onMarkdownSaved,
  markdownAccessScopeKey = null,
  onMarkdownAccessLoss,
  onOpenLink,
  onClose,
}: PreviewFullscreenOverlayProps): ReactElement {
  const viewport = usePreviewStore((s) => s.viewport);
  const triggerRefresh = usePreviewStore((s) => s.triggerRefresh);
  const isCommentMode = useCommentStore((s) => s.commentModeTaskId === taskId);
  const selectedCommentId = useCommentStore((s) => s.selectedCommentId);
  const setCommentMode = useCommentStore((s) => s.setCommentMode);
  const getStaged = useCommentStore((s) => s.getStaged);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const mobileBackBtnRef = useRef<HTMLButtonElement | null>(null);
  const mobileViewport = useMobileViewport();
  const macTrafficLightClearance = useMacTrafficLightClearanceVars();
  const isLandscape = useIsLandscape();
  const {
    chromeVisible: chromeAutoVisible,
    reveal,
    onChromePointerEnter,
    onChromePointerLeave,
  } = usePreviewChromeAutohide({
    isCommentMode,
    ...(iframeRef ? { iframeRef } : {}),
  });
  // Auto-hiding the strip is a pointer trick: a cursor moving back to the top
  // edge brings it out again. A finger has no hover, and the strip now carries
  // the only visible way back, so on a phone — or an iPad — it stays.
  const finePointer = useFinePointer();
  const chromeVisible = chromeAutoVisible || mobileViewport || !finePointer;
  // Scoped to phones on purpose: desktop fullscreen keeps the geometry it has.
  const phoneSlideArtboard = mobileViewport ? slideArtboard : null;
  const deckSlides = phoneSlideArtboard && isHtmlPreview ? (deckEntries ?? []) : [];
  // Not clamped: a bundle can hold a non-slide document, and clamping -1 would
  // render it as "slide 1" with the strip highlighting the wrong cell.
  const deckIndex = deckSlides.findIndex((entry) => entry.path === selectedPath);
  const isMobileDeck = deckIndex >= 0;

  // Leaving fullscreen: if the user tagged comments for the chat (they can stack
  // several here without exiting comment mode), drop comment mode so the split
  // view lands on the chat + composer with the staged chips ready to send.
  const handleClose = useCallback(() => {
    if (getStaged(taskId).length > 0) setCommentMode(false);
    onClose();
  }, [getStaged, taskId, setCommentMode, onClose]);

  // Phones only: the same left-edge drag on a desktop would let a mouse pull
  // the overlay closed by accident.
  const popPreview = useMobileEdgeSwipeBack({ enabled: mobileViewport, targetRef: overlayRef, onBack: handleClose });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (e.defaultPrevented) return;
      if (isCommentMode && selectedCommentId) return;
      const active = document.activeElement;
      if (active instanceof HTMLElement && (active.tagName === "TEXTAREA" || active.tagName === "INPUT")) return;
      if (document.querySelector('[role="menu"]')) return;
      e.preventDefault();
      handleClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [handleClose, isCommentMode, selectedCommentId]);

  useEffect(() => {
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const initialControl = mobileBackBtnRef.current?.offsetParent ? mobileBackBtnRef.current : closeBtnRef.current;
    initialControl?.focus();
    return () => {
      document.body.style.overflow = prevOverflow;
      triggerRef.current?.focus();
    };
  }, [triggerRef]);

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

  const liveSlide = (
    <ScaledArtifactPreview
      surface="fullscreen"
      sessionId={sessionId}
      selectedPath={selectedPath}
      relayArrowKeys={relayArrowKeys}
      viewport={viewport}
      html={isHtmlPreview}
      slideArtboard={isHtmlPreview && isMobileDeck ? phoneSlideArtboard : null}
      versionSource={versionSource}
      markdownCanEdit={markdownCanEdit}
      markdownAccessScopeKey={markdownAccessScopeKey}
      {...(onMarkdownSaved ? { onMarkdownSaved } : {})}
      {...(onMarkdownAccessLoss ? { onMarkdownAccessLoss } : {})}
      {...(onOpenLink ? { onOpenLink } : {})}
      {...(preparedDocumentCache !== undefined && { preparedDocumentCache })}
      {...(legacyArtifact !== undefined && { legacyArtifact })}
      {...(fallbackPath !== undefined && { fallbackPath })}
      {...(iframeRef !== undefined && { iframeRef })}
      comment={
        commentable && !versionSource
          ? {
              taskId,
              targetPath: selectedPath ?? "",
              interactive: isCommentMode,
              artifactVersion,
              canSendToChat: canSendCommentsToChat,
              keepModeOnSendToChat: true,
            }
          : null
      }
    />
  );

  const overlay = (
    <div
      ref={overlayRef}
      role="dialog"
      aria-modal="true"
      aria-label="Preview fullscreen"
      style={macTrafficLightClearance}
      className={cn(
        "app-region-no-drag style-mira fixed inset-0 flex flex-col bg-background text-foreground",
        mobileViewport ? PHONE_OVERLAY_LAYER : DESKTOP_OVERLAY_LAYER,
      )}
      onFocusCapture={reveal}
      onKeyDown={trapFocus}
    >
      <div
        aria-hidden="true"
        className="absolute inset-x-0 top-0 z-30 h-4"
        onMouseEnter={onChromePointerEnter}
        onMouseMove={reveal}
        onMouseLeave={onChromePointerLeave}
      />
      {/* On a phone the strip never hides, so it sits in flow (`phone:relative`)
          and the preview starts below it instead of losing its top under it. */}
      <header
        data-preview-chrome
        role="toolbar"
        aria-label="Preview controls"
        onMouseEnter={onChromePointerEnter}
        onMouseMove={reveal}
        onMouseLeave={onChromePointerLeave}
        className={`${isMobileDeck ? "relative shrink-0" : "absolute inset-x-0 top-0 phone:relative pointer-coarse:relative"} ${TABLET_TOUCH_TOOLBAR} z-20 grid min-h-14 grid-cols-[1fr_auto_1fr] items-center gap-3 border-b border-border bg-background pt-[calc(var(--app-inset-top)+0.5rem)] pr-[max(0.375rem,var(--app-inset-right))] pb-2 pl-[max(0.25rem,var(--app-inset-left),var(--mac-traffic-light-clearance,0px))] phone:grid-cols-[minmax(0,1fr)_auto] phone:gap-1 not-phone:pr-[max(1rem,var(--app-inset-right))] not-phone:pl-[max(1rem,var(--app-inset-left),var(--mac-traffic-light-clearance,0px))] ${chromeVisible ? "" : "pointer-events-none -translate-y-full opacity-0 transition-[opacity,transform] duration-200 ease-out motion-reduce:transition-none"}`}
      >
        <div className="flex min-w-0 items-center gap-1 not-phone:gap-2">
          <Button
            ref={mobileBackBtnRef}
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Back to chat"
            onClick={popPreview}
            className="-ml-2 size-11! shrink-0 text-sidebar-foreground not-phone:hidden"
          >
            <ArrowLeft className="size-5" />
          </Button>
          <span className={cn(MOBILE_SURFACE_TITLE_CLASS, "min-w-0 truncate not-phone:hidden")}>Preview</span>
          <Breadcrumb className="min-w-0 phone:hidden">
            <BreadcrumbList className="flex-nowrap">
              <BreadcrumbItem className="min-w-0">
                <BreadcrumbPage className="block max-w-96 truncate">{title}</BreadcrumbPage>
              </BreadcrumbItem>
            </BreadcrumbList>
          </Breadcrumb>
        </div>
        {/* Phones: the viewport toggle already lives in the right cluster, but
            version history and page switching have no other home — keep them as
            the pre-existing second scrollable row instead of dropping them. */}
        <div
          className={cn(
            "flex items-center justify-center gap-1.5",
            isMobileDeck
              ? "hidden"
              : (isHtmlPreview && showVersionHistory) || navigation
                ? "phone:col-span-2 phone:row-start-2 phone:justify-start phone:overflow-x-auto"
                : "phone:hidden",
          )}
        >
          <span className="contents phone:hidden">
            <PreviewViewportToggle surface="fullscreen" disabled={selectedPath === null && !legacyArtifact} />
          </span>
          {isHtmlPreview && showVersionHistory && (
            <SessionVersionPicker
              projectId={projectId}
              filePath={previewFilePath}
              activeVersion={versionSource?.versionNumber ?? null}
              onSelectVersion={onSelectVersion}
              refreshKey={versionsRefreshKey}
            />
          )}
          {navigation && <PreviewPageSwitcher navigation={navigation} onSelect={onSelectPreviewPath} />}
        </div>
        <div className="flex items-center justify-end gap-1 not-phone:gap-2">
          {/* Phone-sized targets for the strip's own controls; the segmented
          {/* Phone-sized targets for the strip's own controls; the segmented
              viewport switch stays a touch smaller so the row keeps one line.
              A deck renders on its fixed artboard, so the switch does nothing
              for it — dropped on phones, kept on desktop. */}
          {!isMobileDeck && (
            <span className="not-phone:hidden [&_button]:size-9!">
              <PreviewViewportToggle surface="fullscreen" disabled={selectedPath === null && !legacyArtifact} />
            </span>
          )}
          {/* The desktop toolbar's actions, in the same place, at 44px. */}
          {isMobileDeck && deckActions ? (
            <div className="flex items-center gap-0.5 [&_:is(button,a)]:size-11! [&_:is(button,a)_svg]:size-4.5">
              {deckActions}
            </div>
          ) : null}
          <div
            className={cn(
              "flex items-center gap-1 not-phone:gap-2 phone:[&_button]:size-10! phone:[&_button_svg]:size-[1.125rem]",
              isMobileDeck && "hidden",
            )}
          >
            {commentable && (
              <PreviewCommentToggle
                threadId={taskId}
                artifactVersion={artifactVersion}
                disabled={versionSource !== null}
                labelHideClassName="phone:hidden"
              />
            )}
            {isHtmlPreview && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Reload preview"
                    onClick={() => triggerRefresh()}
                    className="size-7! text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
                  >
                    <RefreshCw className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>Reload preview</TooltipContent>
              </Tooltip>
            )}
            {shareControl}
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  ref={closeBtnRef}
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Close fullscreen preview"
                  onClick={handleClose}
                  className="ml-0.5 size-7! text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground phone:hidden"
                >
                  <X className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>Close (Esc)</TooltipContent>
            </Tooltip>
          </div>
        </div>
      </header>
      <div className="min-h-0 flex-1">
        {isMobileDeck && phoneSlideArtboard ? (
          <MobileDeckViewer
            entries={deckSlides}
            activeIndex={deckIndex}
            sessionId={sessionId}
            artboard={phoneSlideArtboard}
            onSelectIndex={(index) => {
              const next = deckSlides[index];
              if (next) onSelectPreviewPath(next.path);
            }}
            renderLiveSlide={() => liveSlide}
            isLandscape={isLandscape}
            {...(preparedDocumentCache !== undefined && { preparedDocumentCache })}
          />
        ) : (
          liveSlide
        )}
      </div>
    </div>
  );

  // A tab pane is `contain: strict` (see TabWorkspace), which makes it the containing
  // block of any `fixed` descendant, so inside the page this overlay would fill only
  // its own pane. Portalling to the body puts it back on the whole window. A phone
  // has one pane that already is the whole screen, so it keeps its place in the page.
  return mobileViewport ? overlay : createPortal(overlay, document.body);
}
