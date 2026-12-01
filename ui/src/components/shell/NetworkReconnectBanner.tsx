import { LoaderCircle } from "lucide-react";
import { useSyncExternalStore } from "react";
import { apiNetworkBackoff } from "../../lib/api-network-backoff";

export function NetworkReconnectBanner() {
  const networkState = useSyncExternalStore(
    apiNetworkBackoff.subscribe,
    apiNetworkBackoff.getSnapshot,
    apiNetworkBackoff.getSnapshot,
  );

  if (!networkState.degraded) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className="pointer-events-none fixed right-3 top-3 z-40 flex min-h-8 max-w-[calc(100vw-1.5rem)] items-center gap-1.5 rounded-md bg-background/80 px-2.5 py-1.5 text-xs text-muted-foreground shadow-sm backdrop-blur-sm sm:right-4 sm:top-4"
    >
      <LoaderCircle className="size-3.5 shrink-0 motion-safe:animate-spin" aria-hidden />
      <span>Reconnecting…</span>
    </div>
  );
}
