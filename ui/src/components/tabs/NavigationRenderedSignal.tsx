import { useEffect } from "react";
import { useSidebarOptional } from "@/components/ui";

/**
 * Rendered inside a pane's Suspense boundary, next to the page. React commits nothing inside a boundary
 * whose page is still loading, so this effect only runs once the destination has actually rendered. That is
 * the moment a tapped row in the phone sheet or tablet drawer may close it: the router's own location moves
 * earlier than that when a tab opens a fresh pane.
 */
export function NavigationRenderedSignal({ locationKey }: { locationKey: string | undefined }) {
  const settle = useSidebarOptional()?.settleNavigationClose;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `locationKey` is the trigger: every rendered location settles a waiting close.
  useEffect(() => {
    settle?.();
  }, [locationKey, settle]);
  return null;
}
