import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { isMinHeightProperty, transformInlineCssText, vhToPx } from "../utils/iframe-vh-fix";

/** Default artboard height – updated once the iframe content loads. */
export const DEFAULT_ARTBOARD_HEIGHT = 4000;

/** Minimum measured artboard height – prevents zero-collapse during load while letting short content fit. */
export const MIN_MEASURED_HEIGHT = 200;

interface UseIframeViewOptions {
  /** The iframe element ref owned by the caller. */
  iframeRef: RefObject<HTMLIFrameElement | null>;
  /** Starting height before content is measured. */
  startHeight: number;
  /** Called when measured content height changes. */
  onHeightChange?: ((h: number) => void) | undefined;
  /** True if current viewport mode is mobile (adds 28px device-chrome offset to reported height). */
  isMobile: boolean;
  /** Cache-key — when it changes, clear load error + reset measured height. */
  resetKey: string;
}

interface UseIframeViewResult {
  contentHeight: number;
  loadError: string | null;
  setLoadError: (msg: string | null) => void;
  handleLoad: () => void;
}

/**
 * Orchestrates an <iframe>'s content-height measurement lifecycle.
 *
 * Owns:
 * - ResizeObserver on iframe body (reacts to font swaps, lazy images)
 * - MutationObserver on <head> (reacts to CDN Tailwind injecting stylesheets)
 * - vh→px CSS rewrite (prevents feedback loop where vh units grow unbounded
 *   in an auto-sized iframe — see #somic-vh-fix stylesheet injection)
 * - Load-error detection (JSON error bodies, "Not Found" titles)
 *
 * Consumer supplies the iframe ref; this hook returns measured height, load
 * error state, and the onLoad callback to wire onto the <iframe>.
 */
export function useIframeView({
  iframeRef,
  startHeight,
  onHeightChange,
  isMobile,
  resetKey,
}: UseIframeViewOptions): UseIframeViewResult {
  const [contentHeight, setContentHeight] = useState(startHeight);
  const lastHeightRef = useRef(startHeight);
  const [loadError, setLoadError] = useState<string | null>(null);
  const measureFrameRef = useRef<number | null>(null);
  const roRef = useRef<ResizeObserver | null>(null);
  const mutationObserverRef = useRef<MutationObserver | null>(null);
  const loadWindowRef = useRef<Window | null>(null);

  // Measure iframe content height
  const measure = useCallback(() => {
    const iframe = iframeRef.current;
    if (!iframe) return;
    try {
      const doc = iframe.contentDocument;
      if (!doc) return;

      // Disable scrolling inside iframe — the canvas handles navigation
      doc.documentElement.style.overflow = "hidden";
      doc.body.style.overflow = "hidden";

      // Measure real content height. Small floor prevents zero-collapse during load,
      // but stays low enough that short content (e.g. a dashboard) fits snugly.
      const h = Math.max(doc.documentElement.scrollHeight, doc.body.scrollHeight, MIN_MEASURED_HEIGHT);

      // Stability guard: skip update if height hasn't meaningfully changed.
      // Prevents ResizeObserver feedback loops with vh-based content.
      if (Math.abs(h - lastHeightRef.current) <= 1) return;
      lastHeightRef.current = h;

      setContentHeight(h);
      onHeightChange?.(h + (isMobile ? 28 : 0));
    } catch {
      // cross-origin — keep default height
    }
  }, [iframeRef, isMobile, onHeightChange]);

  const scheduleMeasure = useCallback(() => {
    if (measureFrameRef.current !== null) return;
    measureFrameRef.current = requestAnimationFrame(() => {
      measureFrameRef.current = null;
      measure();
    });
  }, [measure]);

  const cleanupIframeObservers = useCallback(() => {
    if (measureFrameRef.current !== null) {
      cancelAnimationFrame(measureFrameRef.current);
      measureFrameRef.current = null;
    }
    roRef.current?.disconnect();
    roRef.current = null;
    mutationObserverRef.current?.disconnect();
    mutationObserverRef.current = null;
    if (loadWindowRef.current) {
      loadWindowRef.current.removeEventListener("load", scheduleMeasure);
      loadWindowRef.current = null;
    }
  }, [scheduleMeasure]);

  useEffect(() => {
    setLoadError(null);
    setContentHeight(startHeight);
    lastHeightRef.current = startHeight;
    cleanupIframeObservers();
    // resetKey is intentionally in deps so a URL/key change re-triggers reset.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cleanupIframeObservers, startHeight, resetKey]);

  const handleLoad = useCallback(() => {
    const iframe = iframeRef.current;
    cleanupIframeObservers();
    if (iframe) {
      try {
        const doc = iframe.contentDocument;
        // Detect 404/error responses — the server returns JSON like {"error":"Not Found"}
        if (doc) {
          const bodyText = doc.body?.textContent?.trim() ?? "";
          const title = doc.title?.toLowerCase() ?? "";
          if (
            title.includes("not found") ||
            title.includes("error") ||
            /^\s*\{\s*"error"\s*:/.test(bodyText) ||
            (bodyText.length < 200 && /not found|404/i.test(bodyText))
          ) {
            setLoadError(
              "Design preview not available — the artifact file was not found. This can happen if the generation failed or is still in progress.",
            );
            return;
          }
          setLoadError(null);
        }
        if (doc && !doc.getElementById("__somic-vh-fix")) {
          // Neutralize viewport-height units (vh/dvh/svh/lvh) to prevent infinite iframe growth.
          // In an auto-sized iframe, vh references the iframe's own height, creating a
          // feedback loop: iframe grows → vh grows → content grows → repeat.
          // Fix: replace all vh values in CSS with a fixed pixel reference.
          const REF = 900;

          // Helper: walk CSS rules and replace vh units with fixed pixels.
          // min-height/min-block-size with vh collapses to 0 — in an auto-sized iframe there
          // is no viewport, so forcing a floor just creates empty space below short content.
          const walkRules = (rules: CSSRuleList) => {
            for (const rule of rules) {
              if ("cssRules" in rule) walkRules((rule as CSSGroupingRule).cssRules);
              if (!("style" in rule)) continue;
              const st = (rule as CSSStyleRule).style;
              for (let i = 0; i < st.length; i++) {
                const p = st[i];
                if (!p) continue;
                const v = st.getPropertyValue(p);
                if (v.includes("vh")) {
                  const next = isMinHeightProperty(p) ? "0" : vhToPx(v, REF);
                  st.setProperty(p, next, st.getPropertyPriority(p));
                }
              }
            }
          };

          const walkAllSheets = () => {
            for (const sheet of doc.styleSheets) {
              try {
                walkRules(sheet.cssRules);
              } catch {
                /* cross-origin */
              }
            }
          };

          // 1. Walk existing stylesheet rules (handles static CSS like calc(100vh - 72px))
          walkAllSheets();

          // 2. Walk inline styles. Collapse min-height:*vh to 0 so short content fits.
          doc.querySelectorAll<HTMLElement>("[style]").forEach((el) => {
            if (el.style.cssText.includes("vh")) {
              el.style.cssText = transformInlineCssText(el.style.cssText, REF);
            }
          });

          // 3. Inject !important overrides for Tailwind vh utilities.
          //    Handles Tailwind CDN which generates styles dynamically AFTER page load.
          const s = doc.createElement("style");
          s.id = "__somic-vh-fix";
          s.textContent =
            `.min-h-screen,.min-h-dvh,.min-h-svh,.min-h-lvh{min-height:0!important}` +
            `.h-screen,.h-dvh,.h-svh,.h-lvh{height:auto!important}`;
          doc.head?.appendChild(s);

          // 4. Watch for dynamically-added stylesheets (e.g., Tailwind CDN)
          //    and re-walk their rules to replace vh values in-place.
          if (doc.head) {
            const observer = new MutationObserver((mutations) => {
              const addedStylesheet = mutations.some((mutation) =>
                [...mutation.addedNodes].some((node) => {
                  if (node.nodeType !== Node.ELEMENT_NODE) return false;
                  const element = node as Element;
                  return (
                    element.tagName === "STYLE" ||
                    (element.tagName === "LINK" && element.getAttribute("rel") === "stylesheet")
                  );
                }),
              );
              if (!addedStylesheet) return;
              walkAllSheets();
              scheduleMeasure();
            });
            observer.observe(doc.head, { childList: true });
            mutationObserverRef.current = observer;
          }
        }
      } catch {
        // cross-origin
      }
    }

    scheduleMeasure();
    if (!iframe) return;
    try {
      const doc = iframe.contentDocument;
      if (!doc) return;

      // Re-measure when all sub-resources (images, fonts) finish
      const loadWindow = iframe.contentWindow;
      if (loadWindow) {
        loadWindow.addEventListener("load", scheduleMeasure);
        loadWindowRef.current = loadWindow;
      }

      // Watch for body size changes (lazy images, font swap, etc.)
      const ro = new ResizeObserver(scheduleMeasure);
      ro.observe(doc.body);
      roRef.current = ro;
    } catch {
      // cross-origin
    }
  }, [iframeRef, cleanupIframeObservers, scheduleMeasure]);

  useEffect(() => cleanupIframeObservers, [cleanupIframeObservers]);

  return { contentHeight, loadError, setLoadError, handleLoad };
}
