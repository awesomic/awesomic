/**
 * On a phone the composer and tab bar float over the scrolling list with a gap between
 * them; this theme-aware fade keeps rows from showing through it. Mount it in the same
 * stacking layer as the docked composer (z-40) so it paints above the list and below it.
 */
export function PhoneDockScrim() {
  return (
    <div
      aria-hidden="true"
      data-phone-dock-scrim
      className="pointer-events-none fixed inset-x-0 bottom-0 z-30 h-[calc(var(--app-inset-bottom)+10.5rem)] bg-linear-to-t from-background from-65% to-transparent not-phone:hidden"
    />
  );
}
