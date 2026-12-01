import { type RefObject, useLayoutEffect, useRef } from "react";

/**
 * Close to the iOS keyboard's own slide, so the composer lands with it rather
 * than after it. Compositor-only: the glide animates `transform`, never layout.
 */
const KEYBOARD_EDGE_GLIDE_MS = 280;
const KEYBOARD_EDGE_GLIDE_EASING = "cubic-bezier(0.32, 0.72, 0, 1)";

/** Below this the jump is not visible, and animating it only costs a layer. */
const MIN_GLIDE_PX = 2;

/**
 * Start offset for a FLIP glide after a bottom-anchored edge changed by
 * `next - previous` pixels. A shrinking bottom reserve drops the composer, so it
 * starts that far above its new place (negative) and slides down; a growing one
 * starts below and slides up. `null` when there is nothing worth animating.
 */
export function keyboardEdgeGlideOffset(previousPx: number, nextPx: number): number | null {
  if (!Number.isFinite(previousPx) || !Number.isFinite(nextPx)) return null;
  const offset = nextPx - previousPx;
  return Math.abs(offset) < MIN_GLIDE_PX ? null : offset;
}

function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * The phone composer keeps room for the tab bar and gives it back while the
 * keyboard is up. That room used to vanish in one frame, so the prompt jumped
 * ~72px every time the keyboard opened or closed. This replays the jump as a
 * glide: read how far the bottom padding of `edgeRef` moved, then slide `glideRef`
 * from its old place to the new one.
 *
 * `glideRef` should be an element nothing else transforms — the composer itself
 * may already carry the Safari-tab keyboard lift as an inline transform. The
 * floating new-chat dock does not need this: it already transitions `bottom`.
 */
export function useKeyboardEdgeGlide({
  enabled,
  keyboardOpen,
  edgeRef,
  glideRef,
}: {
  enabled: boolean;
  keyboardOpen: boolean;
  edgeRef: RefObject<HTMLElement | null>;
  glideRef: RefObject<HTMLElement | null>;
}): void {
  const previousEdgeRef = useRef<number | null>(null);

  // Layout effect: the new edge is already laid out but not yet painted, so the
  // first frame the user sees is the old position, not a flash of the new one.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `keyboardOpen` is the trigger; the edge is read from layout
  useLayoutEffect(() => {
    const edgeElement = edgeRef.current;
    if (!enabled || !edgeElement) {
      previousEdgeRef.current = null;
      return;
    }
    const nextEdge = Number.parseFloat(window.getComputedStyle(edgeElement).paddingBottom);
    const previousEdge = previousEdgeRef.current;
    previousEdgeRef.current = nextEdge;
    if (previousEdge === null) return;
    const offset = keyboardEdgeGlideOffset(previousEdge, nextEdge);
    const glideElement = glideRef.current;
    if (offset === null || !glideElement || typeof glideElement.animate !== "function") return;
    if (prefersReducedMotion()) return;
    // A glide still running from the last edge change starts over from the new
    // gap rather than stacking a second transform on top of it.
    for (const animation of glideElement.getAnimations()) {
      if (animation.id === "keyboard-edge-glide") animation.cancel();
    }
    const animation = glideElement.animate([{ transform: `translateY(${offset}px)` }, { transform: "translateY(0)" }], {
      duration: KEYBOARD_EDGE_GLIDE_MS,
      easing: KEYBOARD_EDGE_GLIDE_EASING,
    });
    animation.id = "keyboard-edge-glide";
  }, [edgeRef, enabled, glideRef, keyboardOpen]);
}
