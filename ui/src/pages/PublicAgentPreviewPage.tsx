import { type ReactElement, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { ImagePreview } from "@/components/canvas/preview-renderers/ImagePreview";
import { MarkdownDocument } from "@/components/canvas/preview-renderers/MarkdownDocument";
import { PdfPreview } from "@/components/canvas/preview-renderers/PdfPreview";
import type { PreviewRendererProps } from "@/components/canvas/preview-renderers/renderer-utils";
import { VideoPreview } from "@/components/canvas/preview-renderers/VideoPreview";
import { GuestPreviewComments, MemberPreviewComments } from "@/components/comments/PreviewCommentLayer";
import { ReportContentButton } from "@/components/content-reports/ReportContentButton";
import { ChatBubbleIcon, ChevronLeftIcon, ChevronRightIcon } from "@/components/icons";
import { PreviewLoadState } from "@/components/preview/PreviewLoadState";
import { ViewProjectButton } from "@/components/preview/ViewProjectButton";
import { Button, Button as MiraButton, Toggle } from "@/components/ui";
import { usePreviewLinkRelay } from "@/hooks/use-preview-link-relay";
import { buildCurrentViewerPreviewFetchInit, usePublicAgentPreview } from "@/hooks/use-public-agent-preview";
import { attachLazyPreviewAssetBridge } from "@/lib/agent-preview-lazy-assets";
import { ARTIFACT_IFRAME_SANDBOX } from "@/lib/artifact-iframe-sandbox";
import { displayEmail } from "@/lib/display-email";
import { shouldIgnorePreviewArrowKey } from "@/lib/preview-arrow-relay";
import {
  formatSlideLabel,
  isPresentationSlidePath,
  presentationBundleRootFromSlidePath,
  slideIndexFromPath,
  slidePathFromIndex,
} from "@/lib/preview-navigation";
import { resolveProjectLinkRefPath } from "@/lib/project-html-asset-ref";
import type { PublicAgentPreviewMediaType } from "@/lib/public-agent-preview-content";
import {
  buildCredentialFreePublicPreviewUrl,
  type PublicPreviewNeighborSnapshot,
  probePublicPreviewNeighbors,
  publicPreviewNeighborsForPaths,
} from "@/lib/public-agent-preview-navigation";
import { isNativeShell } from "@/lib/runtime-platform";
import { stashShareReturn } from "@/lib/share-return-intent";
import { useAuthStore } from "@/stores/auth-store";

const MEDIA_RENDERERS: Record<PublicAgentPreviewMediaType, (props: PreviewRendererProps) => ReactElement> = {
  image: ImagePreview,
  video: VideoPreview,
  pdf: PdfPreview,
};

export function PublicAgentPreviewPage(): ReactElement {
  const { sessionId = "" } = useParams<{ sessionId: string }>();
  const user = useAuthStore((s) => s.user);
  const authLoading = useAuthStore((s) => s.isLoading);
  const [searchParams, setSearchParams] = useSearchParams();
  const filePath = normalizeFilePath(searchParams.get("file"));
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [neighborSnapshot, setNeighborSnapshot] = useState<PublicPreviewNeighborSnapshot>({
    sessionId: null,
    previousPath: null,
    nextPath: null,
    previous: false,
    next: false,
  });
  const [isCommentMode, setIsCommentMode] = useState(false);

  const slideIndex = filePath && isPresentationSlidePath(filePath) ? slideIndexFromPath(filePath) : undefined;
  const bundleRoot = filePath ? presentationBundleRootFromSlidePath(filePath) : null;
  const currentLabel = slideIndex ? formatSlideLabel(slideIndex) : "Shared preview";

  const previewUrl = useMemo(() => {
    if (!sessionId || !filePath) return null;
    return buildCredentialFreePublicPreviewUrl(sessionId, filePath);
  }, [filePath, sessionId]);
  const { content, error, errorReason, retry } = usePublicAgentPreview(previewUrl, filePath);
  const preparedDocument = content?.kind === "html" ? content : null;
  const html = preparedDocument?.html ?? null;
  const MediaRenderer = content?.kind === "media" ? MEDIA_RENDERERS[content.mediaType] : null;

  useLayoutEffect(() => {
    const iframe = iframeRef.current;
    if (!iframe || !preparedDocument) return;
    const controller = new AbortController();
    const detach = attachLazyPreviewAssetBridge({
      iframe,
      documentNonce: preparedDocument.documentNonce,
      assets: preparedDocument.lazyAssets,
      fetchInit: buildCurrentViewerPreviewFetchInit(controller.signal),
      documentUrl: preparedDocument.documentUrl,
    });
    return () => {
      controller.abort();
      detach();
    };
  }, [preparedDocument]);

  const selectPath = useCallback(
    (path: string) => {
      setSearchParams({ file: path });
    },
    [setSearchParams],
  );

  // A shared document's link to another file opens it here; a shared link has no Files, so a folder link stays text.
  const resolveSharedLink = useCallback(
    (reference: string) => {
      const target = filePath ? resolveProjectLinkRefPath(reference, filePath) : null;
      return target && !target.folder ? target : null;
    },
    [filePath],
  );
  const openSharedLink = useCallback(
    (target: { path: string; folder: boolean }) => {
      if (!target.folder) selectPath(target.path);
    },
    [selectPath],
  );
  const markdownLinks = useMemo(
    () => ({ resolve: resolveSharedLink, open: openSharedLink }),
    [resolveSharedLink, openSharedLink],
  );
  usePreviewLinkRelay(iframeRef, filePath, openSharedLink);

  const previousPath = slideIndex ? slidePathFromIndex(slideIndex - 1, bundleRoot ?? "") : null;
  const nextPath = slideIndex ? slidePathFromIndex(slideIndex + 1, bundleRoot ?? "") : null;
  const neighbors = publicPreviewNeighborsForPaths(neighborSnapshot, sessionId, previousPath, nextPath);

  useEffect(() => {
    if (!sessionId || !slideIndex) {
      setNeighborSnapshot({ sessionId: null, previousPath: null, nextPath: null, previous: false, next: false });
      return;
    }

    const controller = new AbortController();
    void probePublicPreviewNeighbors(
      sessionId,
      previousPath,
      nextPath,
      controller.signal,
      fetch,
      buildCurrentViewerPreviewFetchInit(controller.signal),
    ).then((availability) => {
      if (!controller.signal.aborted) {
        setNeighborSnapshot({ sessionId, previousPath, nextPath, ...availability });
      }
    });

    return () => controller.abort();
  }, [nextPath, previousPath, sessionId, slideIndex]);

  useEffect(() => {
    if (!slideIndex) return;

    const go = (path: string | null, available: boolean) => {
      if (path && available) selectPath(path);
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (shouldIgnorePreviewArrowKey(event)) return;
      if (event.key === "ArrowLeft") {
        go(previousPath, neighbors.previous);
        event.preventDefault();
      }
      if (event.key === "ArrowRight") {
        go(nextPath, neighbors.next);
        event.preventDefault();
      }
    };

    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: unknown; key?: unknown } | null;
      if (!data || data.type !== "somic:preview-arrow-key" || typeof data.key !== "string") return;
      if (event.source !== iframeRef.current?.contentWindow) return;
      if (data.key === "ArrowLeft") go(previousPath, neighbors.previous);
      if (data.key === "ArrowRight") go(nextPath, neighbors.next);
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("message", onMessage);
    };
  }, [neighbors.next, neighbors.previous, nextPath, previousPath, selectPath, slideIndex]);

  return (
    <main className="flex h-app-screen flex-col bg-background text-foreground">
      <header className="flex min-h-12 shrink-0 items-center justify-between gap-3 border-b border-border bg-surface px-4">
        <div className="min-w-0">
          <p className="truncate text-sm font-medium">{currentLabel}</p>
          {filePath && <p className="truncate text-xs text-muted-foreground">{filePath}</p>}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {slideIndex && (
            <div className="flex items-center gap-1 rounded-full border border-border bg-background p-1">
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                disabled={!previousPath || !neighbors.previous}
                aria-label="Previous slide"
                onClick={() => previousPath && selectPath(previousPath)}
              >
                <ChevronLeftIcon className="size-3.5" />
              </Button>
              <span className="min-w-16 px-1 text-center text-xs font-medium">{currentLabel}</span>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                disabled={!nextPath || !neighbors.next}
                aria-label="Next slide"
                onClick={() => nextPath && selectPath(nextPath)}
              >
                <ChevronRightIcon className="size-3.5" />
              </Button>
            </div>
          )}
          {filePath && content && (
            <ReportContentButton target={{ type: "agent_preview", id: sessionId, path: filePath }} iconOnly />
          )}
          {(user || !isNativeShell()) && filePath && html && (
            <Toggle
              variant="outline"
              size="sm"
              pressed={isCommentMode}
              onPressedChange={setIsCommentMode}
              aria-label={isCommentMode ? "Comments: on" : "Comments: off"}
              className="h-7! gap-1.5 px-2 font-normal! text-muted-foreground data-[state=on]:bg-muted! data-[state=on]:text-foreground!"
            >
              <ChatBubbleIcon className="size-3.5" />
              <span className="text-xs font-normal!">{isCommentMode ? "Comments: on" : "Comments: off"}</span>
            </Toggle>
          )}
          {user && !authLoading && sessionId && <ViewProjectButton sessionId={sessionId} />}
        </div>
      </header>
      <section className="min-h-0 flex-1 bg-app-bg">
        {error ? (
          errorReason === "access_lost" && !authLoading ? (
            <PreviewAccessDenied />
          ) : (
            <PreviewLoadState error={error} onRetry={retry} />
          )
        ) : content?.kind === "markdown" ? (
          <MarkdownDocument
            source={content.source}
            links={markdownLinks}
            className="h-full bg-background px-6 py-8 sm:px-10"
          />
        ) : MediaRenderer && filePath ? (
          <MediaRenderer sessionId={sessionId} path={filePath} />
        ) : html ? (
          <div className="relative h-full w-full">
            <iframe
              ref={iframeRef}
              title="Public shared preview"
              srcDoc={html}
              className="h-full w-full border-0 bg-background"
              referrerPolicy="no-referrer"
              sandbox={ARTIFACT_IFRAME_SANDBOX}
            />
            {filePath &&
              !authLoading &&
              (user ? (
                <MemberPreviewComments
                  sessionId={sessionId}
                  file={filePath}
                  iframeRef={iframeRef}
                  interactive={isCommentMode}
                  user={{ id: user.id, name: user.name }}
                />
              ) : !isNativeShell() ? (
                <GuestPreviewComments
                  sessionId={sessionId}
                  file={filePath}
                  iframeRef={iframeRef}
                  interactive={isCommentMode}
                />
              ) : null)}
          </div>
        ) : (
          <PreviewLoadState error={null} onRetry={retry} />
        )}
      </section>
    </main>
  );
}

function PreviewAccessDenied(): ReactElement {
  const navigate = useNavigate();
  const location = useLocation();
  const user = useAuthStore((s) => s.user);
  const logout = useAuthStore((s) => s.logout);

  const goToLogin = useCallback(async () => {
    stashShareReturn(`${location.pathname}${location.search}`);
    if (user) {
      // A sign-out to switch accounts: Studio's login comes back to this preview (through the web app's sign-out for a migrated customer).
      await logout(`${location.pathname}${location.search}`);
      return;
    }
    navigate("/login", { replace: true });
  }, [location.pathname, location.search, logout, navigate, user]);

  const shownEmail = user ? displayEmail(user.email) : null;
  const heading = user
    ? `This preview isn't shared with ${shownEmail ?? "your account"}.`
    : "You don't have access to this preview.";
  const subtext = user
    ? "Log in with a different account to view this shared preview."
    : "Log in to Awesomic to view this shared preview.";

  return (
    <div className="flex h-full flex-col items-center justify-center gap-4 px-6 text-center">
      <div className="max-w-sm space-y-1.5">
        <p className="text-sm font-medium text-foreground">{heading}</p>
        <p className="text-xs text-muted-foreground">{subtext}</p>
      </div>
      <MiraButton size="sm" onClick={() => void goToLogin()}>
        {user ? "Log in with a different account" : "Log in"}
      </MiraButton>
    </div>
  );
}

function normalizeFilePath(value: string | null): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}
