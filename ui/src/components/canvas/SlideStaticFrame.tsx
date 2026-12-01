import { type ReactElement, useEffect, useState } from "react";
import { ScaledBox } from "@/components/canvas/ScaledBox";
import { cn } from "@/components/ui/cn";
import { ARTIFACT_IFRAME_SANDBOX } from "@/lib/artifact-iframe-sandbox";
import {
  buildPreparedPreviewDocumentCacheKey,
  type PreparedPreviewDocumentCache,
} from "@/lib/prepared-preview-document-cache";
import {
  buildPreviewFetchInit,
  loadPreparedPreviewHtml,
  resolvePreviewUrls,
} from "./preview-renderers/inlined-preview-html";
import { freezeThumbnailHtml } from "./preview-renderers/preview-html-transforms";
import { thumbnailLoadOutcome } from "./thumbnail-load-outcome";

/**
 * How long a thumbnail waits before asking again after the prepared-document
 * cache reported it was at capacity — long enough for an in-flight neighbour to
 * settle and free a slot, short enough that the wait is invisible.
 */
const CAPACITY_RETRY_MS = 150;

interface SlideStaticFrameProps {
  sessionId: string;
  path: string;
  /** Accessible frame title — the slide's label. */
  label: string;
  /** Canonical artboard the slide is authored against, in CSS px. */
  artboard: { width: number; height: number };
  /** Scale the artboard renders at; the caller sizes the box. */
  zoom: number;
  /** Owned by the always-mounted cell: a key held here refetches on every remount. */
  refreshKey: number;
  preparedDocumentCache?: PreparedPreviewDocumentCache;
  /** Size of the failure copy, for the surface showing it. */
  errorClassName?: string;
  /**
   * `still` (default): scripts off and motion frozen, for a filmstrip of many.
   * `live`: the page runs as it does in Preview, for a lone chat result card.
   */
  mode?: "still" | "live";
}

/**
 * A slide rendered still and non-interactive: fetched through the shared
 * prepared-document cache, motion-frozen, sandboxed without scripts. Shared by
 * the desktop filmstrip and the phone filmstrip.
 */
export function SlideStaticFrame({
  sessionId,
  path,
  label,
  artboard,
  zoom,
  refreshKey,
  preparedDocumentCache,
  errorClassName,
  mode = "still",
}: SlideStaticFrameProps): ReactElement {
  const [html, setHtml] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  // Bumped to re-run the load after the cache was momentarily at capacity.
  const [retryTick, setRetryTick] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: retryTick is the intentional re-load trigger after a capacity wait.
  useEffect(() => {
    const controller = preparedDocumentCache ? null : new AbortController();
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    setFailed(false);
    const { previewUrl, assetPreviewUrl } = resolvePreviewUrls(sessionId, path, refreshKey);
    const cacheKey = buildPreparedPreviewDocumentCacheKey(previewUrl, previewUrl);
    // `acquire`, not `getOrLoad`: a pending load with no active subscriber is
    // eligible to be aborted to make room for the next one. A filmstrip mounts a
    // window of thumbnails at once, so unleased thumbnails abort each other past
    // the pending-load cap and settle as blank or "Preview unavailable" cells.
    const lease = preparedDocumentCache
      ? preparedDocumentCache.acquire(cacheKey, (signal) =>
          loadPreparedPreviewHtml(previewUrl, assetPreviewUrl, {
            fetchInit: buildPreviewFetchInit(signal),
          }),
        )
      : null;
    const load =
      lease?.promise ??
      loadPreparedPreviewHtml(previewUrl, assetPreviewUrl, {
        fetchInit: buildPreviewFetchInit(controller?.signal),
      });
    void load
      .then((preparedDocument) => {
        if (cancelled) return;
        setHtml(mode === "live" ? preparedDocument : freezeThumbnailHtml(preparedDocument));
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        const outcome = thumbnailLoadOutcome(error);
        if (outcome === "ignore") return;
        // At capacity every pending load is leased, so nothing can be evicted
        // to make room. That is a queueing state, not a broken slide: release
        // this thumbnail's lease and ask again once a neighbour has settled.
        if (outcome === "retry") {
          lease?.release();
          retryTimer = setTimeout(() => {
            if (!cancelled) setRetryTick((tick) => tick + 1);
          }, CAPACITY_RETRY_MS);
          return;
        }
        setFailed(true);
      });
    return () => {
      cancelled = true;
      if (retryTimer !== null) clearTimeout(retryTimer);
      lease?.release();
      controller?.abort();
    };
  }, [sessionId, path, refreshKey, preparedDocumentCache, retryTick, mode]);

  if (failed)
    return (
      <div
        className={cn(
          "flex size-full items-center justify-center bg-muted px-2 text-center text-muted-foreground",
          errorClassName,
        )}
      >
        Preview unavailable
      </div>
    );
  if (!html) return <div className="size-full animate-pulse bg-muted" />;

  return (
    <ScaledBox width={artboard.width} height={artboard.height} scale={zoom}>
      <iframe
        title={label}
        srcDoc={html}
        // Still: a script-less sandbox freezes JS motion and `freezeThumbnailHtml` does CSS.
        sandbox={mode === "live" ? ARTIFACT_IFRAME_SANDBOX : ""}
        referrerPolicy="no-referrer"
        // The cell is the button; the frame inside it must not take focus too.
        tabIndex={-1}
        className="pointer-events-none block size-full border-0 bg-white"
      />
    </ScaledBox>
  );
}
