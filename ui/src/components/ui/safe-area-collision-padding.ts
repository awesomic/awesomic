import { useSyncExternalStore } from "react";

type Side = "top" | "right" | "bottom" | "left";

/** Radix's `collisionPadding`: one number for every edge, or some edges. */
export type CollisionPadding = number | Partial<Record<Side, number>>;

export type SafeAreaInsets = Record<Side, number>;

const SIDES: readonly Side[] = ["top", "right", "bottom", "left"];
const NO_INSETS: SafeAreaInsets = { top: 0, right: 0, bottom: 0, left: 0 };

/**
 * Grows a menu's collision padding by the screen's safe-area insets, so Radix
 * keeps the menu clear of the status bar, the home indicator and — on a phone
 * held sideways — the Dynamic Island, the way it already keeps it clear of the
 * screen edge. With no insets (desktop, iPad, most of an upright phone) the
 * caller's padding comes back untouched, or Radix's own default of 0.
 */
export function withSafeAreaInsets(padding: CollisionPadding | undefined, insets: SafeAreaInsets): CollisionPadding {
  if (SIDES.every((side) => insets[side] === 0)) return padding ?? 0;
  const base = (side: Side) => (typeof padding === "number" ? padding : (padding?.[side] ?? 0));
  return {
    top: base("top") + insets.top,
    right: base("right") + insets.right,
    bottom: base("bottom") + insets.bottom,
    left: base("left") + insets.left,
  };
}

/**
 * The `--app-inset-*` values (index.css) in pixels. They are `env()` underneath,
 * which script cannot read directly, so a hidden probe pads itself with them
 * and the computed padding comes back resolved.
 */
export function readSafeAreaInsets(): SafeAreaInsets {
  if (typeof document === "undefined" || typeof getComputedStyle !== "function" || !document.body) return NO_INSETS;
  const probe = document.createElement("div");
  probe.setAttribute("aria-hidden", "true");
  probe.style.cssText =
    "position:fixed;visibility:hidden;pointer-events:none;padding:var(--app-inset-top,0px) var(--app-inset-right,0px) var(--app-inset-bottom,0px) var(--app-inset-left,0px)";
  document.body.appendChild(probe);
  const style = getComputedStyle(probe);
  const px = (value: string) => Number.parseFloat(value) || 0;
  const insets = {
    top: px(style.paddingTop),
    right: px(style.paddingRight),
    bottom: px(style.paddingBottom),
    left: px(style.paddingLeft),
  };
  probe.remove();
  return insets;
}

/**
 * A rotation or an iPhone Duo fold changes which edges carry an inset. The
 * store re-measures on `resize`/`orientationchange` and wakes its readers only
 * when a value actually moved. Menu wrappers stay mounted while their menu is
 * closed (Radix gates only the portal), so reading once at mount would keep the
 * orientation the page was opened in.
 */
type ViewportEvents = {
  addEventListener(type: "resize" | "orientationchange", listener: () => void): void;
  removeEventListener(type: "resize" | "orientationchange", listener: () => void): void;
};

export function createSafeAreaInsetsStore(read: () => SafeAreaInsets, target: ViewportEvents | undefined) {
  let current: SafeAreaInsets | null = null;
  const listeners = new Set<() => void>();
  const refresh = () => {
    const next = read();
    if (current && SIDES.every((side) => next[side] === current?.[side])) return;
    current = next;
    for (const listener of listeners) listener();
  };
  return {
    getSnapshot(): SafeAreaInsets {
      current ??= read();
      return current;
    },
    subscribe(onChange: () => void): () => void {
      if (!target) return () => {};
      if (listeners.size === 0) {
        target.addEventListener("resize", refresh);
        target.addEventListener("orientationchange", refresh);
      }
      listeners.add(onChange);
      return () => {
        listeners.delete(onChange);
        if (listeners.size > 0) return;
        target.removeEventListener("resize", refresh);
        target.removeEventListener("orientationchange", refresh);
        // Nobody hears the next rotation, so the next reader measures afresh.
        current = null;
      };
    },
  };
}

const insetsStore = createSafeAreaInsetsStore(readSafeAreaInsets, typeof window === "undefined" ? undefined : window);

/** The collision padding for a menu's content, kept current across rotations and folds. */
export function useSafeAreaCollisionPadding(padding: CollisionPadding | undefined): CollisionPadding {
  const insets = useSyncExternalStore(insetsStore.subscribe, insetsStore.getSnapshot, () => NO_INSETS);
  return withSafeAreaInsets(padding, insets);
}
