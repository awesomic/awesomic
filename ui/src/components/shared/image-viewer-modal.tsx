import { ChevronLeft, ChevronRight, Download, ExternalLink, Info, X } from "lucide-react";
import { Dialog as DialogPrimitive } from "radix-ui";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Button } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { ImageLoadingPlaceholder } from "./image-loading-placeholder";

export type ImageViewerStatus = "loading" | "ready" | "failed";

/** One image the viewer can show. */
export interface ImageViewerItem {
  /** Stable key; the gallery tracks the open image by it while the list around it changes. */
  id: string;
  url: string;
  name: string;
  alt?: string | undefined;
  downloadUrl?: string | undefined;
  openInNewTabUrl?: string | undefined;
  /**
   * Readiness of the image bytes. `loading` shows a spinner while the file is still being
   * published; `failed` replaces the unreadable image once publication gives up.
   */
  status?: ImageViewerStatus | undefined;
  /** A video plays in the viewer with its own controls; it pages and closes like an image but never zooms. */
  kind?: "image" | "video" | undefined;
  /** The thumbnail that shows this image: focus returns there, and the image zooms out of and back into it. */
  trigger?: (() => HTMLElement | null) | undefined;
  /** Optional "Details" action: closes the viewer and hands the image to a richer surface. */
  onShowDetails?: (() => void) | undefined;
}

interface ImageViewerModalProps {
  /** Every image the viewer can page through, in display order. */
  items: readonly ImageViewerItem[];
  /** The image shown; uncontrolled (starting at 0) when omitted. */
  index?: number | undefined;
  onIndexChange?: ((index: number) => void) | undefined;
  onClose: () => void;
  /** Fallback opener for items without their own `trigger`. */
  returnFocusRef?: RefObject<HTMLElement | null> | undefined;
}

interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface Transform {
  scale: number;
  x: number;
  y: number;
}

const MAX_ZOOM = 4;
const DOUBLE_TAP_ZOOM = 2.5;
const DOUBLE_TAP_MS = 280;
const TAP_SLOP_PX = 8;
const DISMISS_DISTANCE_PX = 110;
const DISMISS_VELOCITY_PX_PER_MS = 0.55;
const OPEN_MS = 340;
const CLOSE_MS = 260;
// iOS-like ease-out: quick start, long soft settle.
const SWIPE_DISTANCE_PX = 80;
const SWIPE_VELOCITY_PX_PER_MS = 0.45;
const SLIDE_PX = 64;
const SPRING_EASE = "cubic-bezier(0.32, 0.72, 0, 1)";
const IDENTITY: Transform = { scale: 1, x: 0, y: 0 };

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

function canAnimate(element: Element | null): element is HTMLElement {
  return !!element && typeof (element as HTMLElement).animate === "function";
}

function transformCss({ scale, x, y }: Transform): string {
  return `translate3d(${x}px, ${y}px, 0) scale(${scale})`;
}

/** The thumbnail's on-screen box, or null when it is gone or off-screen (nothing to zoom from). */
function originRectOf(element: HTMLElement | null | undefined): Rect | null {
  if (!element || typeof element.getBoundingClientRect !== "function") return null;
  const box = element.getBoundingClientRect();
  if (box.width < 4 || box.height < 4) return null;
  if (box.bottom < 0 || box.top > window.innerHeight || box.right < 0 || box.left > window.innerWidth) return null;
  return { left: box.left, top: box.top, width: box.width, height: box.height };
}

/** The transform that fits `target` (laid out at its final box) inside `origin`. */
function transformFromTo(target: Rect, origin: Rect): Transform {
  const scale = Math.min(origin.width / target.width, origin.height / target.height);
  return {
    scale,
    x: origin.left + origin.width / 2 - (target.left + target.width / 2),
    y: origin.top + origin.height / 2 - (target.top + target.height / 2),
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** The transform the frame shows right now, mid-animation included; null when the browser can't say. */
function liveTransformOf(frame: HTMLElement): Transform | null {
  if (typeof getComputedStyle !== "function" || typeof DOMMatrixReadOnly !== "function") return null;
  const value = getComputedStyle(frame).transform;
  if (!value || value === "none") return IDENTITY;
  const matrix = new DOMMatrixReadOnly(value);
  return { scale: matrix.a, x: matrix.m41, y: matrix.m42 };
}

/** The image's on-screen box with the frame's zoom, pan, or drag taken off. */
function restingBoxOf(frame: HTMLElement, image: HTMLElement): Rect | null {
  const previous = frame.style.transform;
  frame.style.transform = "none";
  const box = image.getBoundingClientRect();
  frame.style.transform = previous;
  return box.width > 0 ? { left: box.left, top: box.top, width: box.width, height: box.height } : null;
}

/** Keeps a zoomed image covering the stage edges it can reach; at 1x it recenters. */
function clampPan(next: Transform, image: HTMLElement | null, stage: HTMLElement | null): Transform {
  if (!image || !stage || next.scale <= 1) return { scale: Math.max(next.scale, 1), x: 0, y: 0 };
  const maxX = Math.max(0, (image.offsetWidth * next.scale - stage.clientWidth) / 2);
  const maxY = Math.max(0, (image.offsetHeight * next.scale - stage.clientHeight) / 2);
  return { scale: next.scale, x: clamp(next.x, -maxX, maxX), y: clamp(next.y, -maxY, maxY) };
}

/**
 * Full-screen photo viewer in the spirit of iOS Photos: the image zooms out of the
 * thumbnail that opened it, pinches and double-taps to zoom, pans when zoomed, and a
 * downward swipe (or tap on the backdrop, or Escape) sends it back into the thumbnail.
 * With several items it is a gallery: sideways swipe, arrow keys and the side buttons page
 * back and forth, and a counter shows where you are.
 */
export function ImageViewerModal({
  items,
  index: controlledIndex,
  onIndexChange,
  onClose,
  returnFocusRef,
}: ImageViewerModalProps) {
  const [uncontrolledIndex, setUncontrolledIndex] = useState(0);
  const count = items.length;
  const index = clamp(controlledIndex ?? uncontrolledIndex, 0, Math.max(0, count - 1));
  const current = items[index];
  const url = current?.url ?? "";
  const name = current?.name ?? "";
  const alt = current?.alt || name;
  const downloadUrl = current?.downloadUrl;
  const openInNewTabUrl = current?.openInNewTabUrl;
  const status: ImageViewerStatus = current?.status ?? "ready";
  const isVideo = current?.kind === "video";
  const hasPrevious = index > 0;
  const hasNext = index < count - 1;
  // The opener of whatever image is on screen right now: focus and the close animation go back there.
  const openerOf = useCallback(
    (item: ImageViewerItem | undefined): HTMLElement | null => {
      const own = item?.trigger?.();
      if (own?.isConnected) return own;
      return returnFocusRef?.current ?? null;
    },
    [returnFocusRef],
  );
  const currentRef = useRef(current);
  currentRef.current = current;
  const slideFromRef = useRef<-1 | 0 | 1>(0);
  const backdropRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  // The image or video on screen; a video shares the frame and the open animation, never the zoom.
  const imageRef = useRef<HTMLImageElement | HTMLVideoElement | null>(null);
  const setMediaRef = useCallback((node: HTMLImageElement | HTMLVideoElement | null) => {
    imageRef.current = node;
  }, []);
  const transformRef = useRef<Transform>(IDENTITY);
  const pointersRef = useRef(new Map<number, { x: number; y: number }>());
  const gestureRef = useRef<{
    // `pinch-tail`: one finger left after a pinch; it neither pans nor dismisses until it lifts.
    // `swipe`: a sideways drag at 1x that pages to the neighbouring image.
    kind: "none" | "drag" | "swipe" | "pan" | "pinch" | "pinch-tail";
    startX: number;
    startY: number;
    startTime: number;
    moved: boolean;
    base: Transform;
    pinchDistance: number;
    pinchMidX: number;
    pinchMidY: number;
  }>({
    kind: "none",
    startX: 0,
    startY: 0,
    startTime: 0,
    moved: false,
    base: IDENTITY,
    pinchDistance: 0,
    pinchMidX: 0,
    pinchMidY: 0,
  });
  const lastTapRef = useRef<{ time: number; x: number; y: number } | null>(null);
  const tapTimerRef = useRef<number | null>(null);
  const closingRef = useRef(false);
  const openAnimationRef = useRef<Animation | null>(null);
  const openedRef = useRef(false);
  const originRef = useRef<Rect | null>(null);
  const [chromeHidden, setChromeHidden] = useState(false);
  const [zoomed, setZoomed] = useState(false);
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  // A source swap (publication retry) re-decodes the image; it opens in place, not from the thumbnail.
  const loaded = loadedUrl === url;

  // Capture where the thumbnail sits before the dialog's scroll lock can move anything.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only the image the viewer opened on zooms out of its thumbnail.
  useLayoutEffect(() => {
    originRef.current = originRectOf(openerOf(currentRef.current));
  }, []);

  const applyTransform = useCallback((next: Transform, dragProgress = 0) => {
    transformRef.current = next;
    const frame = frameRef.current;
    if (frame) {
      frame.style.transition = "";
      frame.style.transform = transformCss(next);
    }
    const backdrop = backdropRef.current;
    if (backdrop) backdrop.style.opacity = String(1 - Math.min(dragProgress, 1) * 0.85);
  }, []);

  const settle = useCallback((next: Transform) => {
    transformRef.current = next;
    setZoomed(next.scale > 1.01);
    const frame = frameRef.current;
    if (frame) {
      frame.style.transition = prefersReducedMotion() ? "" : `transform ${OPEN_MS}ms ${SPRING_EASE}`;
      frame.style.transform = transformCss(next);
    }
    const backdrop = backdropRef.current;
    if (backdrop) {
      backdrop.style.transition = prefersReducedMotion() ? "" : `opacity ${OPEN_MS}ms ${SPRING_EASE}`;
      backdrop.style.opacity = "1";
    }
  }, []);

  const finishClose = useCallback(() => onClose(), [onClose]);

  // Hand focus back to the thumbnail once the dialog's focus trap has let go; focusing it
  // any earlier is pulled straight back into the still-mounted dialog.
  const openerOfRef = useRef(openerOf);
  openerOfRef.current = openerOf;
  // Details hands the image to another surface, which owns focus from then on.
  const handedOffRef = useRef(false);
  useEffect(
    () => () => {
      if (handedOffRef.current) return;
      const thumbnail = openerOfRef.current(currentRef.current);
      window.setTimeout(() => thumbnail?.focus());
    },
    [],
  );

  // Stop any running open animation or settle transition where it is, so the next gesture or the
  // close animation starts from what is actually on screen.
  const freeze = useCallback(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const live = liveTransformOf(frame) ?? transformRef.current;
    openAnimationRef.current?.cancel();
    openAnimationRef.current = null;
    frame.style.transition = "";
    frame.style.transform = transformCss(live);
    transformRef.current = live;
  }, []);

  const requestClose = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    setChromeHidden(true);
    const frame = frameRef.current;
    const backdrop = backdropRef.current;
    if (prefersReducedMotion() || !canAnimate(frame) || !canAnimate(backdrop)) {
      finishClose();
      return;
    }
    freeze();
    const from = transformRef.current;
    const origin = originRectOf(openerOf(currentRef.current));
    const rest = imageRef.current ? restingBoxOf(frame, imageRef.current) : null;
    let to: Transform;
    if (origin && rest && loaded) {
      to = transformFromTo(rest, origin);
    } else {
      to = { scale: 0.92, x: from.x, y: from.y + (from.y > 0 ? 80 : 0) };
    }
    frame.style.transition = "";
    const fade = !origin || !loaded;
    const animation = frame.animate(
      [
        { transform: transformCss(from), opacity: 1 },
        { transform: transformCss(to), opacity: fade ? 0 : 1 },
      ],
      { duration: CLOSE_MS, easing: SPRING_EASE, fill: "forwards" },
    );
    backdrop.style.transition = "";
    backdrop.animate([{ opacity: backdrop.style.opacity || "1" }, { opacity: 0 }], {
      duration: CLOSE_MS,
      easing: "ease-out",
      fill: "forwards",
    });
    animation.onfinish = finishClose;
    animation.oncancel = finishClose;
  }, [finishClose, freeze, loaded, openerOf]);

  const goTo = useCallback(
    (next: number) => {
      if (closingRef.current || next < 0 || next >= count || next === index) return;
      slideFromRef.current = next > index ? 1 : -1;
      setChromeHidden(false);
      if (controlledIndex === undefined) setUncontrolledIndex(next);
      onIndexChange?.(next);
    },
    [controlledIndex, count, index, onIndexChange],
  );

  // Zoom out of the thumbnail once the image knows its final size.
  const playOpen = useCallback(() => {
    if (openedRef.current) return;
    openedRef.current = true;
    const frame = frameRef.current;
    const image = imageRef.current;
    const origin = originRef.current;
    if (prefersReducedMotion() || !canAnimate(frame) || !image) return;
    const box = image.getBoundingClientRect();
    if (origin && box.width > 0) {
      const from = transformFromTo(box, origin);
      openAnimationRef.current = frame.animate(
        [{ transform: transformCss(from) }, { transform: transformCss(IDENTITY) }],
        { duration: OPEN_MS, easing: SPRING_EASE },
      );
    } else {
      openAnimationRef.current = frame.animate(
        [
          { transform: "scale(0.94)", opacity: 0 },
          { transform: "scale(1)", opacity: 1 },
        ],
        { duration: OPEN_MS * 0.8, easing: SPRING_EASE },
      );
    }
  }, []);

  useEffect(() => {
    const backdrop = backdropRef.current;
    if (!canAnimate(backdrop) || prefersReducedMotion()) return;
    backdrop.animate([{ opacity: 0 }, { opacity: 1 }], { duration: OPEN_MS * 0.8, easing: "ease-out" });
  }, []);

  // New content (a spinner turning into the image, or a retried source) starts unzoomed and centred.
  const contentKey = `${status}\0${url}`;
  const shownContentRef = useRef(contentKey);
  // Before paint, so a committed swipe never shows the new image one frame at the old drag offset.
  useLayoutEffect(() => {
    if (shownContentRef.current === contentKey) return;
    shownContentRef.current = contentKey;
    applyTransform(IDENTITY);
    setZoomed(false);
    // Paging slides the next image in from the side it came from.
    const from = slideFromRef.current;
    slideFromRef.current = 0;
    const frame = frameRef.current;
    if (from === 0 || prefersReducedMotion() || !canAnimate(frame)) return;
    openAnimationRef.current?.cancel();
    openAnimationRef.current = frame.animate(
      [
        { transform: `translate3d(${from * SLIDE_PX}px, 0, 0)`, opacity: 0 },
        { transform: transformCss(IDENTITY), opacity: 1 },
      ],
      { duration: OPEN_MS * 0.8, easing: SPRING_EASE },
    );
  }, [applyTransform, contentKey]);

  // Warm the neighbours so paging shows them at once; only a new neighbour starts a new request.
  const neighbourUrls = [items[index - 1], items[index + 1]]
    .filter((neighbour) => neighbour && (neighbour.status ?? "ready") === "ready" && neighbour.kind !== "video")
    .map((neighbour) => neighbour?.url)
    .join("\n");
  useEffect(() => {
    if (!neighbourUrls || typeof Image !== "function") return;
    for (const src of neighbourUrls.split("\n")) {
      const image = new Image();
      image.decoding = "async";
      image.src = src;
    }
  }, [neighbourUrls]);

  useEffect(
    () => () => {
      if (tapTimerRef.current !== null) window.clearTimeout(tapTimerRef.current);
    },
    [],
  );

  const zoomAt = useCallback(
    (clientX: number, clientY: number, scale: number) => {
      const stage = stageRef.current?.getBoundingClientRect();
      if (!stage || scale <= 1) {
        settle(IDENTITY);
        return;
      }
      const cx = clientX - (stage.left + stage.width / 2);
      const cy = clientY - (stage.top + stage.height / 2);
      const current = transformRef.current;
      const ratio = scale / current.scale;
      settle(
        clampPan(
          { scale, x: cx - (cx - current.x) * ratio, y: cy - (cy - current.y) * ratio },
          imageRef.current,
          stageRef.current,
        ),
      );
    },
    [settle],
  );

  function startPinch() {
    const gesture = gestureRef.current;
    const [a, b] = [...pointersRef.current.values()] as [{ x: number; y: number }, { x: number; y: number }];
    gesture.kind = "pinch";
    gesture.moved = true;
    gesture.base = transformRef.current;
    gesture.pinchDistance = Math.hypot(a.x - b.x, a.y - b.y) || 1;
    gesture.pinchMidX = (a.x + b.x) / 2;
    gesture.pinchMidY = (a.y + b.y) / 2;
  }

  /** Settles the image at its nearest legal zoom and pan. */
  function settleWithinBounds() {
    const current = transformRef.current;
    settle(clampPan({ ...current, scale: clamp(current.scale, 1, MAX_ZOOM) }, imageRef.current, stageRef.current));
  }

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (closingRef.current || event.button > 0) return;
    if ((event.target as Element).closest?.("[data-lightbox-chrome]")) return;
    // A video's own controls take its pointer; the backdrop around it still pages and closes.
    if ((event.target as Element).closest?.("video")) return;
    const pointers = pointersRef.current;
    // A third finger joins nothing; the first two keep driving the pinch.
    if (pointers.size >= 2) return;
    try {
      stageRef.current?.setPointerCapture?.(event.pointerId);
    } catch {
      // A pointer the browser no longer tracks can't be captured; the gesture still works without it.
    }
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const gesture = gestureRef.current;
    if (pointers.size === 2) {
      if (status === "ready") {
        freeze();
        startPinch();
      } else gesture.kind = "pinch-tail";
      return;
    }
    gesture.base = transformRef.current;
    gesture.kind = transformRef.current.scale > 1.01 ? "pan" : "drag";
    gesture.startX = event.clientX;
    gesture.startY = event.clientY;
    gesture.startTime = performance.now();
    gesture.moved = false;
  }

  function onPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const pointers = pointersRef.current;
    if (!pointers.has(event.pointerId)) return;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const gesture = gestureRef.current;
    if (gesture.kind === "pinch-tail") return;
    if (gesture.kind === "pinch" && pointers.size === 2) {
      const [a, b] = [...pointers.values()] as [{ x: number; y: number }, { x: number; y: number }];
      const distance = Math.hypot(a.x - b.x, a.y - b.y);
      const scale = clamp((gesture.base.scale * distance) / gesture.pinchDistance, 0.85, MAX_ZOOM * 1.15);
      const stage = stageRef.current?.getBoundingClientRect();
      if (!stage) return;
      const midX = (a.x + b.x) / 2;
      const midY = (a.y + b.y) / 2;
      const cx = gesture.pinchMidX - (stage.left + stage.width / 2);
      const cy = gesture.pinchMidY - (stage.top + stage.height / 2);
      const ratio = scale / gesture.base.scale;
      applyTransform({
        scale,
        x: cx - (cx - gesture.base.x) * ratio + (midX - gesture.pinchMidX),
        y: cy - (cy - gesture.base.y) * ratio + (midY - gesture.pinchMidY),
      });
      return;
    }
    const dx = event.clientX - gesture.startX;
    const dy = event.clientY - gesture.startY;
    if (!gesture.moved) {
      if (Math.hypot(dx, dy) < TAP_SLOP_PX) return;
      // Only a real drag stops a running animation; a plain tap lets it finish.
      freeze();
      gesture.base = transformRef.current;
      gesture.kind = gesture.base.scale > 1.01 ? "pan" : count > 1 && Math.abs(dx) > Math.abs(dy) ? "swipe" : "drag";
    }
    gesture.moved = true;
    if (gesture.kind === "swipe") {
      // Past the first or last image the pull resists, like a rubber band.
      const atEdge = (dx > 0 && !hasPrevious) || (dx < 0 && !hasNext);
      applyTransform({ scale: 1, x: atEdge ? dx * 0.3 : dx, y: 0 });
      return;
    }
    if (gesture.kind === "pan") {
      applyTransform({ scale: gesture.base.scale, x: gesture.base.x + dx, y: gesture.base.y + dy });
    } else if (gesture.kind === "drag") {
      const progress = Math.abs(dy) / (window.innerHeight * 0.5);
      // The image shrinks a little as it is pulled away, like Photos.
      applyTransform({ scale: 1 - Math.min(progress, 1) * 0.25, x: dx * 0.9, y: dy }, progress);
      if (!chromeHidden) setChromeHidden(true);
    }
  }

  function onPointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    const pointers = pointersRef.current;
    if (!pointers.has(event.pointerId)) return;
    pointers.delete(event.pointerId);
    const gesture = gestureRef.current;

    if (gesture.kind === "pinch" || gesture.kind === "pinch-tail") {
      // The finger left behind after a pinch only holds the image; it never pans or dismisses.
      if (pointers.size > 0) {
        gesture.kind = "pinch-tail";
        return;
      }
      gesture.kind = "none";
      settleWithinBounds();
      return;
    }

    if (pointers.size > 0) return;
    const kind = gesture.kind;
    gesture.kind = "none";
    if (event.type === "pointercancel") {
      // A cancelled swipe-down never dismissed, so bring back the controls it hid.
      if (kind === "drag") setChromeHidden(false);
      if (kind === "swipe") {
        settle(IDENTITY);
        return;
      }
      settleWithinBounds();
      return;
    }

    if (!gesture.moved) {
      handleTap(event);
      return;
    }
    if (kind === "pan") {
      settleWithinBounds();
      return;
    }
    if (kind === "swipe") {
      const dx = event.clientX - gesture.startX;
      const speed = Math.abs(dx) / Math.max(1, performance.now() - gesture.startTime);
      const target = dx < 0 ? index + 1 : index - 1;
      if ((Math.abs(dx) > SWIPE_DISTANCE_PX || speed > SWIPE_VELOCITY_PX_PER_MS) && target >= 0 && target < count) {
        goTo(target);
      } else {
        settle(IDENTITY);
      }
      return;
    }
    const dy = event.clientY - gesture.startY;
    const velocity = Math.abs(dy) / Math.max(1, performance.now() - gesture.startTime);
    if (Math.abs(dy) > DISMISS_DISTANCE_PX || velocity > DISMISS_VELOCITY_PX_PER_MS) {
      requestClose();
    } else {
      setChromeHidden(false);
      settle(IDENTITY);
    }
  }

  function handleTap(event: ReactPointerEvent<HTMLDivElement>) {
    // Pointer capture retargets the release to the stage, so hit-test the image's box instead.
    const box = imageRef.current?.getBoundingClientRect();
    const onImage =
      !!box &&
      event.clientX >= box.left &&
      event.clientX <= box.right &&
      event.clientY >= box.top &&
      event.clientY <= box.bottom;
    if (!onImage) {
      // The backdrop has nothing to zoom, so it closes at once (a zoomed image zooms back out first).
      if (transformRef.current.scale > 1.01) settle(IDENTITY);
      else requestClose();
      return;
    }
    const now = performance.now();
    const last = lastTapRef.current;
    if (last && now - last.time < DOUBLE_TAP_MS && Math.hypot(event.clientX - last.x, event.clientY - last.y) < 30) {
      lastTapRef.current = null;
      if (tapTimerRef.current !== null) window.clearTimeout(tapTimerRef.current);
      tapTimerRef.current = null;
      if (status !== "ready") return;
      zoomAt(event.clientX, event.clientY, transformRef.current.scale > 1.01 ? 1 : DOUBLE_TAP_ZOOM);
      return;
    }
    lastTapRef.current = { time: now, x: event.clientX, y: event.clientY };
    if (tapTimerRef.current !== null) window.clearTimeout(tapTimerRef.current);
    // Wait out a possible second tap; a single tap on the image toggles the controls.
    tapTimerRef.current = window.setTimeout(() => {
      tapTimerRef.current = null;
      setChromeHidden((hidden) => !hidden);
    }, DOUBLE_TAP_MS);
  }

  // Trackpad pinch arrives as ctrl+wheel; a plain wheel pans a zoomed image.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    function onWheel(event: WheelEvent) {
      // A trackpad pinch over the viewer must never zoom the page behind it, even while loading.
      if (event.ctrlKey || event.metaKey) event.preventDefault();
      if (status !== "ready" || closingRef.current || isVideo) return;
      const current = transformRef.current;
      if (event.ctrlKey || event.metaKey) {
        const scale = clamp(current.scale * Math.exp(-event.deltaY * 0.01), 1, MAX_ZOOM);
        const box = stage?.getBoundingClientRect();
        if (!box) return;
        const cx = event.clientX - (box.left + box.width / 2);
        const cy = event.clientY - (box.top + box.height / 2);
        const ratio = scale / current.scale;
        const next = clampPan(
          { scale, x: cx - (cx - current.x) * ratio, y: cy - (cy - current.y) * ratio },
          imageRef.current,
          stageRef.current,
        );
        applyTransform(next);
        setZoomed(next.scale > 1.01);
      } else if (current.scale > 1.01) {
        event.preventDefault();
        applyTransform(
          clampPan({ ...current, x: current.x - event.deltaX, y: current.y - event.deltaY }, imageRef.current, stage),
        );
      }
    }
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [applyTransform, isVideo, status]);

  function onKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    // A focused video keeps its own keys (arrows seek, space plays).
    if ((event.target as Element).closest?.("video")) return;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      // A zoomed image keeps its place; paging starts the next image fresh.
      goTo(event.key === "ArrowLeft" ? index - 1 : index + 1);
      event.preventDefault();
      return;
    }
    if (status !== "ready" || isVideo) return;
    const stage = stageRef.current?.getBoundingClientRect();
    const cx = stage ? stage.left + stage.width / 2 : 0;
    const cy = stage ? stage.top + stage.height / 2 : 0;
    if (event.key === "+" || event.key === "=") zoomAt(cx, cy, clamp(transformRef.current.scale * 1.5, 1, MAX_ZOOM));
    else if (event.key === "-") zoomAt(cx, cy, transformRef.current.scale / 1.5);
    else if (event.key === "0") settle(IDENTITY);
    else return;
    event.preventDefault();
  }

  const showActions = status === "ready" && (downloadUrl || openInNewTabUrl);
  const showDetails = current?.onShowDetails;
  const chromeButton =
    "pointer-events-auto size-11 rounded-full border-white/10 bg-white/12 text-white backdrop-blur-xl backdrop-saturate-150 hover:bg-white/22 hover:text-white focus-visible:ring-white/60 active:scale-90 sm:size-9";
  const pagerButton = cn(
    chromeButton,
    // A disabled pager stays a dimmed hit target: a click past the last image must not fall through to the
    // backdrop, which closes the viewer.
    "absolute top-1/2 -translate-y-1/2 disabled:pointer-events-auto disabled:cursor-default disabled:opacity-30 sm:size-11",
  );

  return (
    <DialogPrimitive.Root
      open
      onOpenChange={(open) => {
        if (!open) requestClose();
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay
          ref={backdropRef}
          data-slot="image-viewer-backdrop"
          className="app-region-no-drag fixed inset-0 z-50 bg-black"
        />
        <DialogPrimitive.Content
          data-slot="image-viewer"
          className="app-region-no-drag fixed inset-0 z-50 flex flex-col text-white outline-none"
          onKeyDown={onKeyDown}
          onOpenAutoFocus={(event) => {
            // Focus the viewer itself so Escape and +/- work without landing on an action first.
            event.preventDefault();
            (event.currentTarget as HTMLElement | null)?.focus?.();
          }}
        >
          <DialogPrimitive.Description className="sr-only">Full-size preview of {alt}.</DialogPrimitive.Description>
          {/* biome-ignore lint/a11y/noStaticElementInteractions: touch gestures here mirror the dialog's keyboard shortcuts (Escape, +, -, 0). */}
          <div
            ref={stageRef}
            data-slot="image-viewer-stage"
            className={cn(
              "relative flex min-h-0 flex-1 touch-none select-none items-center justify-center overflow-hidden",
              "pl-[env(safe-area-inset-left,0px)] pr-[env(safe-area-inset-right,0px)] pt-[max(env(safe-area-inset-top),0px)] pb-[max(env(safe-area-inset-bottom),0px)]",
              isVideo ? "cursor-default" : zoomed ? "cursor-grab active:cursor-grabbing" : "cursor-zoom-in",
            )}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
            onDragStart={(event) => event.preventDefault()}
          >
            <div
              ref={frameRef}
              className="flex size-full items-center justify-center will-change-transform"
              style={{ transformOrigin: "50% 50%" }}
            >
              {status === "loading" ? (
                <ImageLoadingPlaceholder
                  label={`Loading ${alt}`}
                  className="aspect-video w-[min(90vw,40rem)] rounded-2xl bg-white/8 text-white/70"
                />
              ) : status === "failed" ? (
                <p
                  className="flex aspect-video w-[min(90vw,40rem)] items-center justify-center rounded-2xl bg-white/8 px-6 text-center text-sm text-white/75"
                  role="alert"
                >
                  This image couldn't be loaded.
                </p>
              ) : isVideo ? (
                // biome-ignore lint/a11y/useMediaCaption: project videos carry no caption tracks
                <video
                  ref={setMediaRef}
                  key={url}
                  src={url}
                  aria-label={alt}
                  controls
                  autoPlay
                  playsInline
                  onLoadedData={() => {
                    setLoadedUrl(url);
                    playOpen();
                  }}
                  className={cn(
                    "block max-h-[calc(100dvh-env(safe-area-inset-top)-env(safe-area-inset-bottom))] max-w-full bg-black object-contain",
                    "sm:max-h-[calc(100dvh-7rem)] sm:max-w-[calc(100vw-7rem)] sm:rounded-lg sm:shadow-2xl",
                  )}
                />
              ) : (
                <img
                  ref={setMediaRef}
                  src={url}
                  alt={alt}
                  draggable={false}
                  decoding="async"
                  onLoad={() => {
                    setLoadedUrl(url);
                    playOpen();
                  }}
                  className={cn(
                    "block max-h-[calc(100dvh-env(safe-area-inset-top)-env(safe-area-inset-bottom))] max-w-full object-contain",
                    "sm:max-h-[calc(100dvh-7rem)] sm:max-w-[calc(100vw-7rem)] sm:rounded-lg sm:shadow-2xl",
                  )}
                />
              )}
            </div>
          </div>

          <header
            data-lightbox-chrome
            // Hidden controls leave the Tab order too, not just the screen.
            inert={chromeHidden}
            className={cn(
              "pointer-events-none absolute inset-x-0 top-0 flex items-center gap-2 bg-gradient-to-b from-black/55 to-transparent pb-8 pl-[max(env(safe-area-inset-left),0.75rem)] pr-[max(env(safe-area-inset-right),0.75rem)] pt-[max(env(safe-area-inset-top),0.75rem)] transition-opacity duration-200 sm:pl-[max(env(safe-area-inset-left),1rem)] sm:pr-[max(env(safe-area-inset-right),1rem)]",
              chromeHidden && "opacity-0 [&_*]:!pointer-events-none",
            )}
          >
            <div className="flex min-w-0 flex-1 flex-col pl-1">
              <DialogPrimitive.Title className="truncate text-left text-base font-medium text-white/90 [text-shadow:0_1px_2px_rgba(0,0,0,0.4)] sm:text-sm">
                {name}
              </DialogPrimitive.Title>
              {count > 1 ? (
                <span
                  data-slot="image-viewer-counter"
                  className="text-xs tabular-nums text-white/60"
                  aria-live="polite"
                >
                  {index + 1} / {count}
                </span>
              ) : null}
            </div>
            {showDetails ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-lg"
                className={chromeButton}
                onClick={() => {
                  handedOffRef.current = true;
                  showDetails();
                }}
                aria-label="Details"
                title="Details"
              >
                <Info className="size-4.5" aria-hidden="true" />
              </Button>
            ) : null}
            {/* Both actions request the same file, which is unreadable until the image is ready. */}
            {showActions && downloadUrl ? (
              <Button asChild variant="ghost" size="icon-lg" className={chromeButton}>
                <a href={downloadUrl} download={name} title="Download">
                  <Download className="size-4.5" aria-hidden="true" />
                  <span className="sr-only">Download</span>
                </a>
              </Button>
            ) : null}
            {showActions && openInNewTabUrl ? (
              <Button asChild variant="ghost" size="icon-lg" className={chromeButton}>
                <a href={openInNewTabUrl} target="_blank" rel="noopener noreferrer" title="Open in browser">
                  <ExternalLink className="size-4.5" aria-hidden="true" />
                  <span className="sr-only">Open in browser</span>
                </a>
              </Button>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              size="icon-lg"
              className={chromeButton}
              onClick={requestClose}
              aria-label="Close"
              title="Close"
            >
              <X className="size-5" aria-hidden="true" />
            </Button>
          </header>

          {count > 1 ? (
            <div
              data-lightbox-chrome
              inert={chromeHidden}
              className={cn(
                "pointer-events-none absolute inset-0 transition-opacity duration-200",
                chromeHidden && "opacity-0 [&_*]:!pointer-events-none",
              )}
            >
              <Button
                type="button"
                variant="ghost"
                size="icon-lg"
                className={cn(pagerButton, "left-[max(env(safe-area-inset-left),0.75rem)]")}
                onClick={() => goTo(index - 1)}
                disabled={!hasPrevious}
                aria-label="Previous image"
                title="Previous"
              >
                <ChevronLeft className="size-5" aria-hidden="true" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-lg"
                className={cn(pagerButton, "right-[max(env(safe-area-inset-right),0.75rem)]")}
                onClick={() => goTo(index + 1)}
                disabled={!hasNext}
                aria-label="Next image"
                title="Next"
              >
                <ChevronRight className="size-5" aria-hidden="true" />
              </Button>
            </div>
          ) : null}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
