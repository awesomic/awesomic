import { Lock, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { API_BASE, ApiError } from "@/api/client";
import { createTrendPreviewLink, type TrendPreviewLink } from "@/api/gallery";
import { Badge, Button, Skeleton } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { ARTIFACT_IFRAME_SANDBOX } from "@/lib/artifact-iframe-sandbox";
import { computePreviewScale, resolvePreviewRenderWidth } from "@/lib/preview-viewport";

/** Ask for a fresh link this long before the old one lapses, so a reload never hits an expired token. */
const REFRESH_LEAD_MS = 20_000;
/** A failed request is retried once on its own before the Retry button shows. */
const AUTO_RETRY_DELAY_MS = 1_000;

/**
 * `ready.refreshFailed` is a background refresh that failed after a link already showed:
 * the page stays on screen with an inline Retry instead of being torn down.
 */
type LinkState =
  | { status: "loading" }
  | { status: "ready"; link: TrendPreviewLink; refreshFailed: boolean }
  | { status: "error"; errorStatus?: number };

/**
 * A short-lived private preview link (owner or admin only). It refreshes itself before it
 * expires and retries a failed request once; the server refuses everyone else with a 404.
 */
export function useTrendPreviewLink(
  itemId: string,
  request: (id: string) => Promise<TrendPreviewLink> = createTrendPreviewLink,
): { state: LinkState; retry: () => void } {
  const [state, setState] = useState<LinkState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => {
    // A shown page stays mounted while the link is re-requested.
    setState((current) => (current.status === "ready" ? { ...current, refreshFailed: false } : { status: "loading" }));
    setAttempt((value) => value + 1);
  }, []);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // `attempt` re-runs this after Retry.
    void attempt;
    const load = (retriesLeft: number) => {
      request(itemId)
        .then((link) => {
          if (!active) return;
          setState({ status: "ready", link, refreshFailed: false });
          const refreshIn = Math.max(link.expiresAt - Date.now() - REFRESH_LEAD_MS, 5_000);
          timer = setTimeout(() => load(1), refreshIn);
        })
        .catch((error: unknown) => {
          if (!active) return;
          if (retriesLeft > 0) timer = setTimeout(() => load(retriesLeft - 1), AUTO_RETRY_DELAY_MS);
          else {
            const errorStatus = error instanceof ApiError ? error.status : undefined;
            setState((current) => {
              if (current.status === "ready") return { ...current, refreshFailed: true };
              return errorStatus === undefined ? { status: "error" } : { status: "error", errorStatus };
            });
          }
        });
    };
    load(1);
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
    };
  }, [attempt, itemId, request]);

  return { state, retry };
}

/**
 * The page rendered at a desktop width and scaled down to fit, so a small stage shows the
 * real desktop layout instead of reflowing it. Sandboxed with scripts only: no same-origin
 * access to Awesomic, because the page is submitted content.
 */
function TrendPreviewFrame({ src, title }: { src: string; title: string }) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [panel, setPanel] = useState({ width: 0, height: 0, windowWidth: 0 });

  const measure = useCallback(() => {
    const element = containerRef.current;
    if (!element || typeof element.getBoundingClientRect !== "function") return;
    const rect = element.getBoundingClientRect();
    const windowWidth = window.innerWidth;
    setPanel((previous) =>
      previous.width === rect.width && previous.height === rect.height && previous.windowWidth === windowWidth
        ? previous
        : { width: rect.width, height: rect.height, windowWidth },
    );
  }, []);

  useLayoutEffect(() => {
    measure();
    const element = containerRef.current;
    const observer = element && typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    if (element) observer?.observe(element);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [measure]);

  const renderWidth = resolvePreviewRenderWidth("desktop", panel.windowWidth);
  const scale = computePreviewScale(panel.width, renderWidth);
  const renderHeight = scale > 0 && panel.height > 0 ? panel.height / scale : null;

  return (
    <div ref={containerRef} className="absolute inset-0 overflow-hidden bg-background" data-trend-preview-canvas>
      <iframe
        src={src}
        title={`${title} — live preview`}
        style={{
          width: `${renderWidth}px`,
          height: renderHeight === null ? "100%" : `${renderHeight}px`,
          transform: `scale(${scale})`,
          transformOrigin: "top left",
        }}
        className="absolute top-0 left-0 block border-0 bg-background"
        sandbox={ARTIFACT_IFRAME_SANDBOX}
        referrerPolicy="no-referrer"
      />
    </div>
  );
}

/**
 * The preview frame for a private link. Each renewed link replaces the frame's source before
 * the old one expires, so lazy assets and in-page navigation never hit a lapsed token. The
 * trade-off is a reload about every ten minutes, which resets scroll; this preview is for the
 * owner and admins only. A failed background refresh shows an inline Retry.
 */
export function TrendPreviewLinkFrame({
  link,
  title,
  refreshFailed,
  onRetry,
}: {
  link: TrendPreviewLink;
  title: string;
  refreshFailed: boolean;
  onRetry: () => void;
}) {
  return (
    <>
      <TrendPreviewFrame src={`${API_BASE}${link.url}`} title={title} />
      {refreshFailed ? (
        <div
          className="absolute inset-x-3 bottom-3 flex items-center justify-between gap-3 rounded-md border border-border bg-background px-3 py-2 shadow-sm"
          role="alert"
          data-trend-preview-refresh-failed
        >
          <p className="text-sm text-muted-foreground">The preview link couldn't be renewed.</p>
          <Button variant="outline" size="sm" onClick={onRetry}>
            <RefreshCw className="size-3.5" />
            Retry
          </Button>
        </div>
      ) : null}
    </>
  );
}

export function TrendPrivateBadge({ className }: { className?: string }) {
  return (
    <Badge variant="secondary" className={cn("gap-1 shadow-sm", className)} data-trend-private-badge>
      <Lock className="size-3" aria-hidden="true" />
      Private — only you can see this
    </Badge>
  );
}

/** Owner/admin live preview of a trend's frozen copy, filling its positioned parent. */
export function TrendLivePreview({
  itemId,
  title,
  request,
}: {
  itemId: string;
  title: string;
  request?: (id: string) => Promise<TrendPreviewLink>;
}) {
  const { state, retry } = useTrendPreviewLink(itemId, request);

  if (state.status === "loading") {
    return <Skeleton className="absolute inset-0 rounded-none" data-trend-preview-loading />;
  }
  if (state.status === "error") {
    return (
      <div
        className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-muted px-6 text-center"
        role="alert"
      >
        <p className="text-sm text-muted-foreground">The live preview isn't available right now.</p>
        <Button variant="outline" size="sm" onClick={retry}>
          <RefreshCw className="size-3.5" />
          Retry
        </Button>
      </div>
    );
  }
  return (
    <TrendPreviewLinkFrame
      key={itemId}
      link={state.link}
      title={title}
      refreshFailed={state.refreshFailed}
      onRetry={retry}
    />
  );
}
