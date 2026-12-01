import { useIsMobile } from "@/components/ui/use-mobile";

/**
 * Whether the navigation panel is docked beside the page: every window that is not a phone. A phone has the
 * same panels in its Menu sheet, which is closed while a page is read, so a page that would otherwise hand
 * its own tabs to the panel (Team settings, Explore) keeps them on a phone.
 */
export function useNavV2Active(): boolean {
  // The phone predicate alone: unlike the full breakpoint hook it does not re-render on every resize.
  return !useIsMobile();
}
