import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePreviewEditDocument } from "@/hooks/use-preview-edit-document";
import {
  isPreviewAnchorsMessage,
  isPreviewHitMessage,
  isPreviewScrolledMessage,
  PREVIEW_HITTEST_MESSAGE,
  PREVIEW_SCROLL_MESSAGE,
  PREVIEW_TRACK_MESSAGE,
  type PreviewAnchorRect,
  type PreviewScrollState,
} from "@/lib/preview-comment-anchor";
import {
  isPreviewEditStylesMessage,
  PREVIEW_EDIT_APPLY_MESSAGE,
  PREVIEW_EDIT_GETSTYLES_MESSAGE,
} from "@/lib/preview-edit-protocol";
import { useEditStore } from "@/stores/edit-store";
import { usePreviewStore } from "@/stores/preview-store";
import { uuid } from "@/utils/uuid";

/** Single tracked anchor id for the selected-element highlight box. */
const HIGHLIGHT_ANCHOR_ID = "somic-edit-selected";

// Background-independent frames: a blue core wrapped in a white halo via layered
// box-shadow, so the selection reads on both dark and light surfaces (the old
// single-color outline vanished on dark backgrounds).
const SELECT_RING = "0 0 0 2px #2563eb, 0 0 0 3.5px #ffffff";
const HOVER_RING = "0 0 0 1px #2563eb, 0 0 0 2px #ffffff";
const SELECT_FILL = "rgba(37, 99, 235, 0.08)";

interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface HoverHit {
  selector: string;
  tag: string;
  left: number;
  top: number;
  width: number;
  height: number;
}

interface EditOverlayProps {
  iframeRef?: React.RefObject<HTMLIFrameElement | null>;
  /** When false the overlay is inert (edit-mode off) — no click-to-select. */
  interactive?: boolean;
  /** Scale the iframe is rendered at (CSS zoom) — maps screen clicks to iframe px. */
  zoom?: number;
}

/**
 * Click-to-select + hover-to-highlight layer for the visual editor (§52),
 * mirroring `CommentOverlay`'s hit-test bridge. Hovering rAF-throttles a
 * hit-test that resolves the deepest element under the pointer to a stable
 * nth-of-type selector and draws a hover frame + tag chip; clicking selects it
 * (asks the runtime for its styles/text via `edit-getstyles`). The frames are
 * `pointer-events-none` so `document.elementFromPoint` always resolves the
 * deepest child (drill-down works even inside a selected card).
 */
export const EditOverlay = memo(function EditOverlay({ iframeRef, interactive = true, zoom }: EditOverlayProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const selection = useEditStore((s) => s.selection);
  const selectElement = useEditStore((s) => s.selectElement);
  const edits = useEditStore((s) => s.edits);
  const textEdits = useEditStore((s) => s.textEdits);
  const textOriginals = useEditStore((s) => s.textOriginals);
  const imageEdits = useEditStore((s) => s.imageEdits);
  const imageOriginals = useEditStore((s) => s.imageOriginals);
  const imageLive = useEditStore((s) => s.imageLive);

  const [scroll, setScroll] = useState<PreviewScrollState | null>(null);
  const [highlight, setHighlight] = useState<PreviewAnchorRect | null>(null);
  const [hover, setHover] = useState<HoverHit | null>(null);
  const { readySeq, canPick } = usePreviewEditDocument(iframeRef, interactive);
  // Correlate the latest hit-test → getstyles round-trip so a stale reply from
  // rapid re-clicks never overwrites the current selection.
  const pendingHitReqRef = useRef<string | null>(null);
  const pendingStylesReqRef = useRef<string | null>(null);
  const pendingHoverReqRef = useRef<string | null>(null);
  const hoverPointRef = useRef<{ x: number; y: number } | null>(null);
  const hoverRafRef = useRef<number | null>(null);

  const selectedSelector = selection?.selector ?? null;

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const win = iframeRef?.current?.contentWindow;
      if (!win || e.source !== win) return;
      if (isPreviewScrolledMessage(e.data)) {
        const { scrollTop, scrollLeft, scrollWidth, scrollHeight, clientWidth, clientHeight } = e.data;
        setScroll({ scrollTop, scrollLeft, scrollWidth, scrollHeight, clientWidth, clientHeight });
        return;
      }
      if (isPreviewAnchorsMessage(e.data)) {
        const rect = e.data.anchors.find((a) => a.id === HIGHLIGHT_ANCHOR_ID);
        setHighlight(rect && rect.found ? rect : null);
        return;
      }
      if (isPreviewHitMessage(e.data) && e.data.requestId === pendingHoverReqRef.current) {
        // Hover hit-test resolved → draw the hover frame + tag chip.
        const h = e.data;
        if (typeof h.tag === "string" && typeof h.left === "number" && typeof h.top === "number") {
          setHover({
            selector: h.selector,
            tag: h.tag,
            left: h.left,
            top: h.top,
            width: h.width ?? 0,
            height: h.height ?? 0,
          });
        }
        return;
      }
      if (isPreviewHitMessage(e.data) && e.data.requestId === pendingHitReqRef.current) {
        // Click hit-test resolved to a selector → ask the runtime for its styles/text.
        const gid = uuid();
        pendingStylesReqRef.current = gid;
        // nosemgrep
        win.postMessage({ type: PREVIEW_EDIT_GETSTYLES_MESSAGE, requestId: gid, selector: e.data.selector }, "*");
        return;
      }
      if (isPreviewEditStylesMessage(e.data) && e.data.requestId === pendingStylesReqRef.current) {
        selectElement({
          selector: e.data.selector,
          tag: e.data.tag,
          text: e.data.text,
          computed: e.data.computed,
          inlineCss: e.data.inlineCss,
          editableText: e.data.editableText,
          imageSrc: e.data.imageSrc,
        });
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [iframeRef, selectElement]);

  // A fresh document doesn't know the selected element's current styles (the
  // viewport may have changed), so re-read them on every `edit-ready`.
  useEffect(() => {
    if (readySeq === 0) return;
    const win = iframeRef?.current?.contentWindow;
    const selector = useEditStore.getState().selection?.selector;
    if (!win || !selector) return;
    const gid = uuid();
    pendingStylesReqRef.current = gid;
    // nosemgrep
    win.postMessage({ type: PREVIEW_EDIT_GETSTYLES_MESSAGE, requestId: gid, selector }, "*");
  }, [readySeq, iframeRef]);

  // Track the selected element so the runtime reports its live rect (the
  // highlight box). Posting an empty list clears tracking when nothing is picked.
  // biome-ignore lint/correctness/useExhaustiveDependencies: readySeq re-sends tracking to a freshly loaded document
  useEffect(() => {
    const win = iframeRef?.current?.contentWindow;
    if (!win) return;
    const anchors = selectedSelector ? [{ id: HIGHLIGHT_ANCHOR_ID, selector: selectedSelector }] : [];
    // nosemgrep
    win.postMessage({ type: PREVIEW_TRACK_MESSAGE, anchors }, "*");
  }, [selectedSelector, iframeRef, readySeq]);

  // Live-apply: the iframe's edit state is a pure function of the store, so on
  // any change (edit, undo, redo) we re-sync the *whole* state in one message —
  // the runtime rebuilds its live <style> + text from scratch, so undo never
  // leaves a stale rule behind.
  // biome-ignore lint/correctness/useExhaustiveDependencies: readySeq re-sends live edits to a freshly loaded document
  useEffect(() => {
    const win = iframeRef?.current?.contentWindow;
    if (!win) return;
    const textBySelector = new Map(textEdits.map((t) => [t.selector, t.value]));
    const texts = Object.keys(textOriginals).map((selector) => ({
      selector,
      value: textBySelector.get(selector) ?? textOriginals[selector] ?? "",
    }));
    const editedImages = new Set(imageEdits.map((i) => i.selector));
    const images = Object.keys(imageOriginals).map((selector) => ({
      selector,
      value: editedImages.has(selector) ? (imageLive[selector] ?? "") : (imageOriginals[selector] ?? ""),
    }));
    // nosemgrep
    win.postMessage({ type: PREVIEW_EDIT_APPLY_MESSAGE, op: "sync", styles: edits, texts, images }, "*");
  }, [edits, textEdits, textOriginals, imageEdits, imageOriginals, imageLive, iframeRef, readySeq]);

  // Relay wheel deltas into the cross-origin iframe so the page still scrolls
  // while the overlay covers it (same bridge comment-mode uses).
  useEffect(() => {
    if (!canPick) return;
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const win = iframeRef?.current?.contentWindow;
      if (!win) return;
      e.preventDefault();
      const factor = (zoom ?? usePreviewStore.getState().zoom) || 1;
      let deltaX = e.deltaX;
      let deltaY = e.deltaY;
      if (e.deltaMode === 1) {
        deltaX *= 16;
        deltaY *= 16;
      } else if (e.deltaMode === 2) {
        const page = el.clientHeight || 800;
        deltaX *= page;
        deltaY *= page;
      }
      // nosemgrep
      win.postMessage({ type: PREVIEW_SCROLL_MESSAGE, deltaX: deltaX / factor, deltaY: deltaY / factor }, "*");
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [canPick, iframeRef, zoom]);

  const pointToIframe = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } | null => {
      const container = containerRef.current;
      if (!container) return null;
      const rect = container.getBoundingClientRect();
      const z = (zoom ?? usePreviewStore.getState().zoom) || 1;
      return { x: (clientX - rect.left) / z, y: (clientY - rect.top) / z };
    },
    [zoom],
  );

  const handleClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (e.detail !== 1) return;
      const win = iframeRef?.current?.contentWindow;
      if (!win) return;
      const pt = pointToIframe(e.clientX, e.clientY);
      if (!pt) return;
      const requestId = uuid();
      pendingHitReqRef.current = requestId;
      // nosemgrep
      win.postMessage({ type: PREVIEW_HITTEST_MESSAGE, requestId, x: pt.x, y: pt.y }, "*");
    },
    [iframeRef, pointToIframe],
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      hoverPointRef.current = { x: e.clientX, y: e.clientY };
      if (hoverRafRef.current !== null) return;
      hoverRafRef.current = requestAnimationFrame(() => {
        hoverRafRef.current = null;
        const pending = hoverPointRef.current;
        const win = iframeRef?.current?.contentWindow;
        if (!pending || !win) return;
        const pt = pointToIframe(pending.x, pending.y);
        if (!pt) return;
        const requestId = uuid();
        pendingHoverReqRef.current = requestId;
        // nosemgrep
        win.postMessage({ type: PREVIEW_HITTEST_MESSAGE, requestId, x: pt.x, y: pt.y }, "*");
      });
    },
    [iframeRef, pointToIframe],
  );

  const handlePointerLeave = useCallback(() => {
    if (hoverRafRef.current !== null) {
      cancelAnimationFrame(hoverRafRef.current);
      hoverRafRef.current = null;
    }
    hoverPointRef.current = null;
    setHover(null);
  }, []);

  useEffect(() => {
    return () => {
      if (hoverRafRef.current !== null) cancelAnimationFrame(hoverRafRef.current);
    };
  }, []);

  const scrollLeft = scroll?.scrollLeft ?? 0;
  const scrollTop = scroll?.scrollTop ?? 0;

  // Selected element's box in overlay (un-zoomed) px: the runtime reports the
  // rect in document space, so subtract the live scroll offset.
  const box = useMemo<Box | null>(() => {
    if (!highlight || !highlight.found) return null;
    return {
      left: highlight.left - scrollLeft,
      top: highlight.top - scrollTop,
      width: highlight.width,
      height: highlight.height,
    };
  }, [highlight, scrollLeft, scrollTop]);

  const hoverBox = useMemo<Box | null>(() => {
    if (!hover) return null;
    if (hover.selector === selectedSelector) return null;
    return {
      left: hover.left - scrollLeft,
      top: hover.top - scrollTop,
      width: hover.width,
      height: hover.height,
    };
  }, [hover, selectedSelector, scrollLeft, scrollTop]);

  return (
    <div
      ref={containerRef}
      data-edit-overlay="true"
      className={canPick ? "absolute inset-0 z-10 cursor-pointer" : "pointer-events-none absolute inset-0 z-[5]"}
      onClick={canPick ? handleClick : undefined}
      onPointerMove={canPick ? handlePointerMove : undefined}
      onPointerLeave={canPick ? handlePointerLeave : undefined}
    >
      {hoverBox && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute rounded-xs"
          style={{
            left: hoverBox.left,
            top: hoverBox.top,
            width: hoverBox.width,
            height: hoverBox.height,
            boxShadow: HOVER_RING,
          }}
        >
          <span className="-top-5 absolute left-0 rounded-sm bg-primary px-1.5 py-0.5 font-medium text-primary-foreground text-xs leading-none">
            {hover?.tag}
          </span>
        </div>
      )}
      {box && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute rounded-xs"
          style={{
            left: box.left,
            top: box.top,
            width: box.width,
            height: box.height,
            boxShadow: SELECT_RING,
            background: SELECT_FILL,
          }}
        />
      )}
    </div>
  );
});
