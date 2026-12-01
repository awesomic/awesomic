/**
 * How the app sidebar is drawn on the current screen.
 *
 * - `docked`: beside the content, open or collapsed per the user's saved choice.
 * - `phone-sheet`: a full-width sheet over a phone screen.
 * - `tablet-drawer`: a drawer that slides over an upright iPad or a Split View
 *   pane, so the content keeps the full width and the saved docked choice is
 *   left untouched.
 *
 * A phone always wins: the two viewport predicates do not overlap, but if they
 * ever did the phone shell is the one every phone-only surface expects.
 */
type SidebarPresentation = "docked" | "phone-sheet" | "tablet-drawer";

export function resolveSidebarPresentation(viewport: { phone: boolean; tabletCompact: boolean }): SidebarPresentation {
  if (viewport.phone) return "phone-sheet";
  if (viewport.tabletCompact) return "tablet-drawer";
  return "docked";
}

/**
 * Whether the sidebar is drawn over the content rather than beside it. Its open
 * flag is then transient (a navigation, a scrim tap or a rotation closes it)
 * and is never written to the saved docked state.
 */
export function sidebarOverlaysContent(presentation: SidebarPresentation): boolean {
  return presentation === "phone-sheet" || presentation === "tablet-drawer";
}

/**
 * Where keyboard focus goes when the tablet drawer closes. A dismissal (Escape,
 * a scrim tap, "Hide sidebar", a swipe) hands it back to the header toggle that
 * opened the drawer, so a keyboard user is not dropped onto the page body. A
 * navigation from the drawer leaves it to the page it opened, and focus that
 * has already moved somewhere real (a dialog the drawer opened) stays put.
 */
export function drawerCloseReturnsFocusToToggle(input: { closedForNavigation: boolean; focusLost: boolean }): boolean {
  return !input.closedForNavigation && input.focusLost;
}
