import { parseBrowserTabPath } from "../../lib/browser-contract";
import { ChatRunningSpinner } from "../project/chat-status-marker";
import { cn } from "../ui/cn";
import { SiteIcon } from "./BrowserAddressField";
import { isNewTabUrl } from "./browser-address";
import { useBrowserStore } from "./browser-store";

/**
 * A browser tab's icon in the strip: the site's favicon (through the public
 * favicon resolver, never fetched from the site itself), a spinner while the
 * page loads, a globe until the page is known.
 */
export function BrowserTabIcon({ path, className }: { path: string; className?: string | undefined }) {
  const tabId = parseBrowserTabPath(path)?.tabId ?? "";
  const url = useBrowserStore((state) => state.tabs[tabId]?.url ?? "");
  const loading = useBrowserStore((state) => state.tabs[tabId]?.loading ?? false);
  // A blank new tab has nothing to load; Chrome may still report it loading.
  if (loading && !isNewTabUrl(url))
    return (
      <span
        role="img"
        aria-label="Loading"
        className={cn("flex size-4 shrink-0 items-center justify-center", className)}
      >
        <ChatRunningSpinner className="!size-3.5 text-muted-foreground" />
      </span>
    );
  return <SiteIcon url={url} className={className} />;
}
