import { type ReactNode, useEffect } from "react";
import { parseBrowserTabLink } from "../../lib/browser-contract";
import { SiteIcon } from "../browser/BrowserAddressField";
import { refreshBrowserSession } from "../browser/browser-session";
import { useBrowserStore } from "../browser/browser-store";
import { focusBrowserTab } from "../browser/browser-tabs";
import { useContextProjectId } from "../browser/use-context-project-id";
import { Button } from "../ui";

export const BROWSER_TAB_LINK_COPY = { open: "Open tab", notYours: "not in your browser" } as const;

/**
 * Whether a chip can open its tab: yes while this window does not know the
 * person's tab list yet (it opens and checks), no once the list is known and
 * the tab is not in it (a teammate's tab in a shared chat, or one closed since).
 */
export function browserTabLinkOpenable(
  tabId: string,
  known: { listed: boolean; ids: readonly string[]; gone: boolean },
): boolean {
  return !known.listed || (known.ids.includes(tabId) && !known.gone);
}

const EMPTY_IDS: string[] = [];

/** How long one re-read of a project's tab list answers every inert chip of that project. */
const INERT_REFRESH_MS = 60_000;
const inertRefreshedAt = new Map<string, number>();

/**
 * An inert chip may only be inert because this window missed a tab-list
 * change (a dropped event stream): re-read the list once per project per
 * minute, never waking the browser, so a stale list heals itself.
 */
function refreshForInertChip(projectId: string): void {
  const now = Date.now();
  const last = inertRefreshedAt.get(projectId);
  if (last !== undefined && now - last < INERT_REFRESH_MS) return;
  inertRefreshedAt.set(projectId, now);
  void refreshBrowserSession(projectId);
}

/**
 * An agent's `[title](browser-tab:<id>)` link: a chip with the site's icon and
 * the tab's title. A click brings that exact tab forward — or opens it — never
 * a second copy. Every member of a shared chat sees the chip, but only the
 * owner's browser has the tab: for anyone else it is plain text, never a start.
 */
function BrowserTabLink({ tabId, children }: { tabId: string; children: ReactNode }) {
  const projectId = useContextProjectId();
  const meta = useBrowserStore((state) => state.tabs[tabId] ?? null);
  const gone = useBrowserStore((state) => Boolean(state.gone[tabId]));
  const listed = useBrowserStore((state) => Boolean(projectId && state.listed[projectId]));
  const ids = useBrowserStore((state) => (projectId ? state.projectTabs[projectId] : undefined) ?? EMPTY_IDS);
  const inert = Boolean(projectId) && !browserTabLinkOpenable(tabId, { listed, ids, gone });
  useEffect(() => {
    if (inert && projectId) refreshForInertChip(projectId);
  }, [inert, projectId]);
  if (!projectId) return <>{children}</>;
  if (inert)
    return (
      <span data-browser-tab-link={tabId} data-browser-tab-link-inert className="mx-0.5 inline align-middle">
        {children}
        <span className="ml-1 text-xs text-muted-foreground">({BROWSER_TAB_LINK_COPY.notYours})</span>
      </span>
    );
  return (
    <Button
      variant="outline"
      size="xs"
      data-browser-tab-link={tabId}
      title={meta?.url ?? undefined}
      onClick={() => focusBrowserTab(projectId, tabId, meta?.title || textOf(children) || undefined)}
      className="mx-0.5 inline-flex h-6 max-w-full gap-1.5 rounded-full pr-2 pl-1.5 align-middle font-normal"
    >
      <SiteIcon url={meta?.url ?? ""} className="size-3.5" />
      <span className="max-w-60 truncate">{children}</span>
      <span className="text-muted-foreground">{BROWSER_TAB_LINK_COPY.open}</span>
    </Button>
  );
}

/** The plain text of a link label, for the tab's name before the page reports its own. */
function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("").trim();
  return "";
}

/** The chip for an `<a href="browser-tab:…">`, or null for any other link. */
export function renderBrowserTabLink(href: string, children: ReactNode, key: string): ReactNode | null {
  const tabId = parseBrowserTabLink(href);
  return tabId ? (
    <BrowserTabLink key={key} tabId={tabId}>
      {children}
    </BrowserTabLink>
  ) : null;
}
