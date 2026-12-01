import { NATIVE_HAPTIC_METHOD, NATIVE_SHELL_PLUGIN, nativePlugin } from "./runtime-platform";

/**
 * Phone-only haptics. Three engines, best first:
 *  1. Native shell (iOS UIFeedbackGenerator / Android HapticFeedbackConstants)
 *     through `AwesomicShell.haptic` — see mobile/BRIDGE-CONTRACT.md.
 *  2. Android browsers / PWA: `navigator.vibrate` with short, tuned patterns.
 *  3. iOS Safari / home-screen PWA (17.4+): toggling a hidden
 *     `<input type="checkbox" switch>` plays the system selection tick. WebKit
 *     plays it only inside a live tap, so iOS web gets one tick per tap and no
 *     outcome haptics (toasts, agent finished, long press) — those need the app.
 * Desktop, tablets and touch laptops never vibrate: everything is gated on a
 * phone-sized screen with a coarse pointer.
 */
export const HAPTIC_KINDS = ["selection", "light", "medium", "heavy", "success", "warning", "error"] as const;
type HapticKind = (typeof HAPTIC_KINDS)[number];

/** Android vibration patterns in ms. Kept short: long buzzes feel cheap. */
export const VIBRATION_PATTERNS: Record<HapticKind, number | number[]> = {
  selection: 6,
  light: 10,
  medium: 16,
  heavy: 26,
  success: [12, 60, 18],
  warning: [20, 80, 20],
  error: [24, 50, 24, 50, 30],
};

/** A follow-up beat this soon after another (a Copy tap, then its "Copied" toast) is dropped. */
const ECHO_WINDOW_MS = 700;

export function isHapticKind(value: unknown): value is HapticKind {
  return typeof value === "string" && (HAPTIC_KINDS as readonly string[]).includes(value);
}

/** Phone operating systems only: iPhone/iPod and Android phones (Android tablets omit "Mobile"). */
export const PHONE_UA = /iPhone|iPod|Android.*Mobile/;

/**
 * Same test as the boot splash in index.html: a phone OS, a touch pointer and a
 * phone-sized screen (the short side does not change with rotation).
 */
function isPhone(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return (
    PHONE_UA.test(navigator.userAgent) &&
    window.matchMedia("(pointer: coarse)").matches &&
    Math.min(window.screen.width, window.screen.height) <= 500
  );
}

function prefersReducedMotion(): boolean {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

function isAppleTouch(): boolean {
  const ua = navigator.userAgent;
  return /iPhone|iPod/.test(ua);
}

let iosSwitch: HTMLLabelElement | null = null;

function iosTick(): void {
  if (!iosSwitch?.isConnected) {
    const label = document.createElement("label");
    label.setAttribute("aria-hidden", "true");
    label.style.cssText =
      "position:fixed;width:1px;height:1px;overflow:hidden;opacity:0;pointer-events:none;left:-9px;top:-9px";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.setAttribute("switch", "");
    input.tabIndex = -1;
    label.appendChild(input);
    document.body.appendChild(label);
    iosSwitch = label;
  }
  iosSwitch.click();
}

let lastAt = Number.NEGATIVE_INFINITY;

/**
 * Play one haptic. Safe to call anywhere; a no-op on desktop and unsupported
 * devices. `echo` marks a follow-up beat (toast, agent finished) that is
 * dropped when a tap just played one, so one action never buzzes twice.
 */
export function haptic(kind: HapticKind = "light", { echo = false }: { echo?: boolean } = {}): void {
  if (!isPhone()) return;
  const now = performance.now();
  // Nested handlers on one tap must not double-buzz either.
  if (now - lastAt < (echo ? ECHO_WINDOW_MS : 40)) return;

  const plugin = nativePlugin(NATIVE_SHELL_PLUGIN, [NATIVE_HAPTIC_METHOD]);
  if (plugin) {
    // Native feedback follows the system haptics setting on both platforms.
    lastAt = now;
    void (plugin[NATIVE_HAPTIC_METHOD] as (options: { kind: HapticKind }) => Promise<unknown>)({ kind }).catch(
      () => {},
    );
    return;
  }
  if (prefersReducedMotion()) return;
  if (typeof navigator.vibrate === "function" && !isAppleTouch()) {
    lastAt = now;
    navigator.vibrate(VIBRATION_PATTERNS[kind]);
    return;
  }
  if (isAppleTouch() && navigator.userActivation?.isActive) {
    lastAt = now;
    iosTick();
  }
}

const SEND_SELECTOR = 'button[type="submit"], button[aria-label^="Send"]';
const COPY_SELECTOR = 'button[aria-label^="Copy"], [data-slot="input-group-button"][aria-label^="Copy"]';
const STOP_SELECTOR = 'button[aria-label^="Stop"], button[aria-label^="Pause"]';
const DESTRUCTIVE_SELECTOR = '[data-variant="destructive"]';
// Menus, sheets, popovers and selects opening from a tap.
const OPENER_SELECTOR = 'button[aria-haspopup], [role="combobox"]';
const PICK_SELECTOR =
  '[role="switch"], [role="tab"], [role="radio"], [role="option"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], input[type="checkbox"], input[type="radio"]';
const TAP_SELECTOR = [
  "[data-haptic]",
  PICK_SELECTOR,
  SEND_SELECTOR,
  COPY_SELECTOR,
  STOP_SELECTOR,
  DESTRUCTIVE_SELECTOR,
  OPENER_SELECTOR,
].join(", ");

/**
 * Which haptic a tap on `target` deserves, or null for none. Explicit
 * `data-haptic` wins (`data-haptic="none"` opts out); otherwise only controls
 * whose tap is a real state change get one, so ordinary links stay silent.
 */
export function hapticForTarget(target: Element | null): HapticKind | null {
  const el = target?.closest<HTMLElement>(TAP_SELECTOR);
  if (!el || el.closest('[disabled], [aria-disabled="true"]')) return null;
  const explicit = el.closest<HTMLElement>("[data-haptic]")?.dataset.haptic;
  if (explicit !== undefined) return isHapticKind(explicit) ? explicit : null;
  if (el.matches(SEND_SELECTOR)) return "medium";
  if (el.matches(COPY_SELECTOR)) return "success";
  if (el.matches(STOP_SELECTOR)) return "medium";
  if (el.matches(DESTRUCTIVE_SELECTOR)) return "warning";
  if (el.matches(OPENER_SELECTOR)) return "light";
  return "selection";
}

/** Sonner toast type → haptic; info and loading toasts stay silent. */
export function hapticForToast(type: string | null): HapticKind | null {
  return type === "success" || type === "warning" || type === "error" ? type : null;
}

/** One delegated listener for the whole app; returns its uninstaller. */
export function installHaptics(doc: Document = document): () => void {
  // Desktop keeps no listener at all.
  if (!isPhone()) return () => {};
  const onClick = (event: MouseEvent) => {
    // The iOS switch fires its own click — never react to it.
    if (event.target instanceof Element && event.target.closest("label") === iosSwitch) return;
    const kind = hapticForTarget(event.target instanceof Element ? event.target : null);
    if (kind) haptic(kind);
  };
  doc.addEventListener("click", onClick, { capture: true, passive: true });
  // Toast outcomes: a success / warning / error toast appearing gets its matching beat.
  const toasts = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (!(node instanceof HTMLElement)) continue;
        // Sonner mounts its list together with the first toast, so look inside too.
        const toast = node.matches("[data-sonner-toast]") ? node : node.querySelector("[data-sonner-toast]");
        const kind = hapticForToast(toast?.getAttribute("data-type") ?? null);
        // One beat per batch is enough.
        if (kind) return haptic(kind, { echo: true });
      }
    }
  });
  toasts.observe(doc.body, { childList: true, subtree: true });
  return () => {
    doc.removeEventListener("click", onClick, { capture: true });
    toasts.disconnect();
  };
}
