import { type ImgHTMLAttributes, useCallback, useEffect, useRef, useState } from "react";
import { API_BASE } from "../../api/client";
import { galleryVideoPlaybackCoordinator } from "../../lib/gallery-video-playback";

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";
/** Start loading a cover a screen-edge ahead, vertically and inside horizontal carousels. */
const LOAD_ROOT_MARGIN = "320px 320px";

interface DataSaverConnection extends EventTarget {
  saveData?: boolean;
}

function dataSaverConnection(): DataSaverConnection | null {
  if (typeof navigator === "undefined") return null;
  return (navigator as Navigator & { connection?: DataSaverConnection }).connection ?? null;
}

function hasReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.(REDUCED_MOTION_QUERY).matches === true;
}

function hasSaveData(): boolean {
  return dataSaverConnection()?.saveData === true;
}

/**
 * The nearest ancestor that scrolls sideways (a carousel). The viewport alone
 * cannot prefetch a carousel's next card: the scroller clips the card before
 * the root margin applies, so the card is observed against the scroller.
 */
function horizontalScrollParent(element: HTMLElement): HTMLElement | null {
  if (typeof window.getComputedStyle !== "function") return null;
  for (let node = element.parentElement; node; node = node.parentElement) {
    const overflowX = window.getComputedStyle(node).overflowX;
    if (overflowX === "auto" || overflowX === "scroll") return node;
  }
  return null;
}

function playErrorName(error: unknown): unknown {
  return (error as { name?: unknown } | null)?.name;
}

export function galleryMediaUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) throw new Error("Gallery media must use a same-origin path");
  if (path.startsWith("/api/") && API_BASE.endsWith("/api")) return `${API_BASE.slice(0, -4)}${path}`;
  return `${API_BASE}${path.startsWith("/") ? "" : "/"}${path}`;
}

/** Cover posters are rendered 960x540 (worker-engine gallery cover profile). */
const POSTER_WIDTH = 960;
const POSTER_HEIGHT = 540;

/**
 * Loading attributes for a card's poster `<img>`. Below-the-fold posters wait
 * until they are near the viewport; a first-row (`priority`) poster is the
 * likely LCP image, so it loads eagerly at high fetch priority. The intrinsic
 * size reserves the box before the image arrives.
 */
export function galleryPosterImageProps(
  priority: boolean,
): Pick<ImgHTMLAttributes<HTMLImageElement>, "width" | "height" | "decoding" | "loading" | "fetchPriority"> {
  const size = { width: POSTER_WIDTH, height: POSTER_HEIGHT, decoding: "async" } as const;
  return priority ? { ...size, loading: "eager", fetchPriority: "high" } : { ...size, loading: "lazy" };
}

/**
 * Autoplay for a gallery cover: every cover at least half visible plays, with
 * no cap on how many play at once. Loads go through the page-wide two-operation
 * queue; off-screen covers pause and drop their source. Reduced motion,
 * Save-Data, `explicitOnly` (iframe embed) and a refused autoplay all keep the
 * poster and offer an explicit "Play preview" instead.
 */
export function useGalleryVideoPlayback(
  ownerId: string,
  videoUrl: string | null | undefined,
  options: { explicitOnly?: boolean } = {},
) {
  const containerRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const loadSettlerRef = useRef<(() => void) | null>(null);
  const [withinLoadRange, setWithinLoadRange] = useState(false);
  const [scrollerNearViewport, setScrollerNearViewport] = useState(true);
  const [visibleEnough, setVisibleEnough] = useState(false);
  const [documentHidden, setDocumentHidden] = useState(
    () => typeof document !== "undefined" && document.visibilityState === "hidden",
  );
  const [restricted, setRestricted] = useState(
    () => options.explicitOnly === true || hasReducedMotion() || hasSaveData(),
  );
  const [explicitPlayback, setExplicitPlayback] = useState(false);
  const [autoplayRefused, setAutoplayRefused] = useState(false);
  const [playable, setPlayable] = useState(false);
  const [videoPlaying, setVideoPlaying] = useState(false);
  const [failed, setFailed] = useState(false);
  const previousVideoUrlRef = useRef(videoUrl);

  useEffect(() => {
    const element = containerRef.current;
    if (!element || typeof IntersectionObserver !== "function") return;
    const scroller = horizontalScrollParent(element);
    const observers: IntersectionObserver[] = [];
    const watch = (
      target: Element,
      init: IntersectionObserverInit,
      onEntry: (entry: IntersectionObserverEntry) => void,
    ) => {
      const observer = new IntersectionObserver(([entry]) => {
        if (entry) onEntry(entry);
      }, init);
      observer.observe(target);
      observers.push(observer);
    };
    // Inside a carousel a card loads when it is near the carousel's visible
    // strip AND the carousel itself is near the viewport.
    watch(element, { root: scroller, rootMargin: LOAD_ROOT_MARGIN, threshold: 0 }, (entry) =>
      setWithinLoadRange(entry.isIntersecting),
    );
    if (scroller) {
      setScrollerNearViewport(false);
      watch(scroller, { root: null, rootMargin: LOAD_ROOT_MARGIN, threshold: 0 }, (entry) =>
        setScrollerNearViewport(entry.isIntersecting),
      );
    }
    watch(element, { root: null, threshold: [0, 0.5, 1] }, (entry) => setVisibleEnough(entry.intersectionRatio >= 0.5));
    return () => {
      for (const observer of observers) observer.disconnect();
    };
  }, []);

  useEffect(() => {
    const updateVisibility = () => {
      const hidden = document.visibilityState === "hidden";
      setDocumentHidden(hidden);
      // Low Power Mode may have ended while the page was away: let autoplay try again.
      if (!hidden) setAutoplayRefused(false);
    };
    document.addEventListener("visibilitychange", updateVisibility);
    return () => document.removeEventListener("visibilitychange", updateVisibility);
  }, []);

  useEffect(() => {
    const motion = window.matchMedia?.(REDUCED_MOTION_QUERY);
    const connection = dataSaverConnection();
    const updateRestriction = () => setRestricted(options.explicitOnly === true || hasReducedMotion() || hasSaveData());
    motion?.addEventListener?.("change", updateRestriction);
    connection?.addEventListener?.("change", updateRestriction);
    return () => {
      motion?.removeEventListener?.("change", updateRestriction);
      connection?.removeEventListener?.("change", updateRestriction);
    };
  }, [options.explicitOnly]);

  const releaseElement = useCallback(() => {
    const video = videoRef.current;
    loadSettlerRef.current?.();
    loadSettlerRef.current = null;
    galleryVideoPlaybackCoordinator.release(ownerId);
    if (!video) return;
    video.pause();
    video.removeAttribute("src");
    video.load();
    setPlayable(false);
    setVideoPlaying(false);
  }, [ownerId]);

  const allowedToLoad = withinLoadRange && scrollerNearViewport && (!restricted || explicitPlayback);
  useEffect(() => {
    if (previousVideoUrlRef.current === videoUrl) return;
    previousVideoUrlRef.current = videoUrl;
    releaseElement();
    setFailed(false);
    setExplicitPlayback(false);
    setAutoplayRefused(false);
    setPlayable(false);
    setVideoPlaying(false);
  }, [releaseElement, videoUrl]);

  useEffect(() => {
    const video = videoRef.current;
    if (!videoUrl || !allowedToLoad || !video || failed) {
      if (!allowedToLoad) releaseElement();
      return;
    }
    if (video.getAttribute("src")) return;

    const cancel = galleryVideoPlaybackCoordinator.schedule(
      ownerId,
      "load",
      () =>
        new Promise<void>((resolve) => {
          if (video.getAttribute("src")) {
            resolve();
            return;
          }
          let settled = false;
          const settle = () => {
            if (settled) return;
            settled = true;
            loadSettlerRef.current = null;
            video.removeEventListener("loadedmetadata", settle);
            video.removeEventListener("error", settle);
            resolve();
          };
          loadSettlerRef.current = settle;
          video.addEventListener("loadedmetadata", settle, { once: true });
          video.addEventListener("error", settle, { once: true });
          video.src = galleryMediaUrl(videoUrl);
          video.load();
        }),
    );
    return () => {
      cancel();
      releaseElement();
    };
  }, [allowedToLoad, failed, ownerId, releaseElement, videoUrl]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !visibleEnough || documentHidden || failed || (restricted && !explicitPlayback)) {
      video?.pause();
      galleryVideoPlaybackCoordinator.stop(ownerId);
      setVideoPlaying(false);
      return;
    }
    // Explicit playback starts synchronously in the click handler, including
    // while media loads. A later canplay event must not pause that gesture.
    // A refused autoplay waits for that click instead of retrying on every scroll.
    if (!playable || explicitPlayback || autoplayRefused) return;
    return galleryVideoPlaybackCoordinator.schedule(
      ownerId,
      "start",
      async () => {
        video.muted = true;
        try {
          await video.play();
        } catch (error) {
          const name = playErrorName(error);
          // NotAllowedError: the browser refused autoplay (iOS Low Power Mode, autoplay policy).
          // AbortError: a pause() interrupted play(), not a failure. Anything else broke playback.
          if (name === "NotAllowedError") setAutoplayRefused(true);
          else if (name !== "AbortError") {
            setFailed(true);
            setPlayable(false);
          }
          throw error;
        }
      },
      () => {
        video.pause();
        setVideoPlaying(false);
      },
    );
  }, [autoplayRefused, documentHidden, explicitPlayback, failed, ownerId, playable, restricted, visibleEnough]);

  useEffect(() => () => releaseElement(), [releaseElement]);

  const playExplicitly = useCallback(() => {
    const video = videoRef.current;
    if (!videoUrl || !video || documentHidden) return;
    setFailed(false);
    setExplicitPlayback(true);
    const admitted = galleryVideoPlaybackCoordinator.startNow(
      ownerId,
      () => {
        if (!video.getAttribute("src")) {
          video.setAttribute("src", galleryMediaUrl(videoUrl));
          video.load();
        }
        video.muted = true;
        return video.play();
      },
      () => {
        video.pause();
        setVideoPlaying(false);
      },
    );
    if (!admitted) setFailed(true);
  }, [documentHidden, ownerId, videoUrl]);

  const onCanPlay = useCallback(() => setPlayable(true), []);
  const onPlaying = useCallback(() => {
    setFailed(false);
    setAutoplayRefused(false);
    setVideoPlaying(true);
  }, []);
  const onError = useCallback(() => {
    setFailed(true);
    setPlayable(false);
    setVideoPlaying(false);
    galleryVideoPlaybackCoordinator.stop(ownerId);
  }, [ownerId]);

  return {
    containerRef,
    videoRef,
    videoPlaying,
    showPlayPreview: Boolean(videoUrl) && (restricted || autoplayRefused) && !videoPlaying,
    playExplicitly,
    onCanPlay,
    onPlaying,
    onError,
  };
}
