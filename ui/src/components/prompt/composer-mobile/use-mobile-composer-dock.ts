import type { RefObject } from "react";
import { useMobileKeyboardOpen, useMobileKeyboardTransform } from "@/hooks/use-mobile-keyboard";

/**
 * The bottom tab bar's height, spelled as whole utility classes because Tailwind
 * only sees literals: one to dock a control positioned against the viewport
 * right on the bar (a docked new-chat composer uses
 * MOBILE_NAV_COMPOSER_DOCKED_CLASS instead, which adds the shared gap), one to
 * reserve the same room under a composer that sits in flow. The in-flow
 * one leaves the safe-area inset out on purpose — the page shell it lives in
 * already pads for it, and counting it twice lifts that composer a home
 * indicator's height above the one on the outer pages.
 */
export const MOBILE_NAV_DOCKED_CLASS = "bottom-[calc(var(--app-inset-bottom)+4.5rem)]";
export const MOBILE_NAV_RESERVE_CLASS = "pb-[4.5rem]";

/**
 * The in-chat composer's reserve: the bar plus the same breathing room the
 * Recents composer keeps above it (Recents docks at inset + 5rem), so a phone
 * shows one gap between composer and tab bar on every page.
 */
export const MOBILE_NAV_COMPOSER_RESERVE_CLASS = "pb-20";

/**
 * A docked new-chat composer keeps the same 12px gap above the tab bar as the
 * Recents and in-chat composers (inset + 5rem), so every page shows one gap.
 */
export const MOBILE_NAV_COMPOSER_DOCKED_CLASS = "bottom-[calc(var(--app-inset-bottom)+5rem)]";

/**
 * The Duo's cover screen held sideways insets the tab bar and every mobile
 * composer to the 1.5rem page gutter: edges for the fixed ones, padding for the
 * in-flow ones. One literal each, so the bar and the composers can't drift apart.
 */
export const PHONE_COVER_LANDSCAPE_DOCK_GUTTER_CLASS =
  "phone-cover-landscape:left-[calc(var(--app-inset-left)+1.5rem)] phone-cover-landscape:right-[calc(var(--app-inset-right)+1.5rem)]";
export const PHONE_COVER_LANDSCAPE_FLOW_GUTTER_CLASS = "phone-cover-landscape:px-6";

/**
 * A page that both docks a new-chat composer over the tab bar AND scrolls a list
 * behind it has to clear the pair, not just the bar — otherwise the last row
 * never scrolls out from under the composer. Same inset reasoning as above.
 */
export const MOBILE_NAV_AND_COMPOSER_RESERVE_CLASS = "pb-[13rem]";

/**
 * The bottom reserve a scrolling mobile tab body needs: the bar plus the docked
 * composer when one is present, the bar alone otherwise. One expression so call
 * sites can't hand-copy the conditional and drop the bar-only fallback.
 */
export function mobileTabBarReserveClass(composerDocked: boolean): string {
  return composerDocked ? MOBILE_NAV_AND_COMPOSER_RESERVE_CLASS : MOBILE_NAV_RESERVE_CLASS;
}

export interface MobileComposerDock {
  keyboardOpen: boolean;
}

/**
 * Keeps a docked mobile composer on top of the keyboard. A standalone PWA
 * shrinks the layout viewport, so the composer rides up on its own; a Safari tab
 * only shrinks the visual viewport and needs the reported overlap as a lift.
 */
export function useMobileComposerDock(enabled: boolean, elementRef: RefObject<HTMLElement | null>): MobileComposerDock {
  return { keyboardOpen: useMobileKeyboardTransform(enabled, elementRef) };
}

/** Reserve-only consumers rerender on the open/closed edge, never on viewport pixels. */
export function useMobileComposerKeyboardState(enabled: boolean): boolean {
  return useMobileKeyboardOpen(enabled);
}
