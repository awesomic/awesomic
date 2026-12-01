import { useIsMobile, useIsTabletCompact } from "@/components/ui";

/**
 * Whether the window draws one pane at a time: a phone, or an iPad held
 * upright (or in a Split View pane), where two panes side by side would leave
 * each a phone-width column. The split itself is kept — the tab strip switches
 * between its tabs — and turning the iPad sideways shows both panes again.
 */
export function useSinglePane(): boolean {
  const phone = useIsMobile();
  const tabletCompact = useIsTabletCompact();
  return phone || tabletCompact;
}
