import { GlobeIcon, SearchIcon } from "lucide-react";
import { SiteIcon } from "../browser/BrowserAddressField";
import { type AddressInput, displayHost, resolveAddressInput } from "../browser/browser-address";
import { BROWSER_TABS_OFFERED } from "../browser/browser-offered";
import { browserTabsShown } from "../browser/browser-tabs";
import { useBrowserHistory } from "../browser/use-browser-history";
import { CommandGroup, CommandItem } from "../ui";

/** The launcher's web row for typed text, or null when there is no project to browse in. */
export function launcherWebTarget(
  query: string,
  projectId: string | null,
  offered: boolean = BROWSER_TABS_OFFERED,
): AddressInput | null {
  if (!browserTabsShown(projectId, offered)) return null;
  return resolveAddressInput(query);
}

/**
 * The launcher's browser rows: typed text that looks like an address opens it
 * ("Open github.com"); any other text can search the web; and pages from the
 * person's history in this project match as they type.
 */
export function BrowserLauncherGroups({
  query,
  projectId,
  placement,
  onOpenUrl,
}: {
  query: string;
  projectId: string | null;
  /** An address goes above the chats; a web search below them. */
  placement: "top" | "bottom";
  onOpenUrl: (url: string) => void;
}) {
  const target = launcherWebTarget(query, projectId);
  const history = useBrowserHistory(projectId, query, placement === "bottom" && Boolean(target), 5);
  if (!target) return null;
  if (placement === "top") {
    if (target.kind !== "url") return null;
    return (
      <CommandGroup heading="Web" forceMount>
        {/* The text is the address; show it whatever cmdk's own filter thinks of it. */}
        <CommandItem value={`web open ${target.url}`} forceMount onSelect={() => onOpenUrl(target.url)}>
          <GlobeIcon />
          <span className="min-w-0 flex-1 truncate">Open {target.host}</span>
          <span className="shrink-0 text-xs text-muted-foreground">Browser tab</span>
        </CommandItem>
      </CommandGroup>
    );
  }
  return (
    <>
      {target.kind === "search" && (
        <CommandGroup heading="Web" forceMount>
          <CommandItem value={`web search ${target.query}`} forceMount onSelect={() => onOpenUrl(target.url)}>
            <SearchIcon />
            <span className="min-w-0 flex-1 truncate">Search the web for “{target.query}”</span>
          </CommandItem>
        </CommandGroup>
      )}
      {history.entries.length > 0 && (
        <CommandGroup heading="Browser history" forceMount>
          {history.entries.map((entry) => (
            <CommandItem
              key={entry.url}
              value={`history ${entry.url}`}
              forceMount
              onSelect={() => onOpenUrl(entry.url)}
            >
              <SiteIcon url={entry.url} />
              <span className="min-w-0 flex-1 truncate">{entry.title || displayHost(entry.url)}</span>
              <span className="max-w-28 shrink-0 truncate text-xs text-muted-foreground">{displayHost(entry.url)}</span>
            </CommandItem>
          ))}
        </CommandGroup>
      )}
    </>
  );
}
