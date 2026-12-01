/**
 * Historical entry point for the phone predicate. The definition now lives in
 * `components/ui/use-mobile` so the shell, the sidebar and the composer cannot drift
 * apart on what counts as a phone; this module stays as the alias the app
 * already imports.
 */

import { useIsMobile } from "@/components/ui/use-mobile";

export { isMobileViewport, MOBILE_VIEWPORT_QUERY } from "@/components/ui/use-mobile";

export function useMobileViewport(): boolean {
  return useIsMobile();
}
