// Relative imports (not @/) so bun test resolves them from the pure-builder test.
import { useLocation } from "react-router-dom";
import { tabTargetForRoute } from "../../hooks/use-tab-route-sync";
import {
  type AgentV2RouteMode,
  buildAgentV2RouteSearchParams,
  isExpandablePanelMode,
  readAgentV2RouteState,
} from "../../lib/agent-v2-route-state";
import { chatSearchOf } from "../../lib/chat-view-tabs";
import { useTabsStore } from "../../stores/tabs-store";

function withQuery(params: URLSearchParams): string {
  const query = params.toString();
  return query ? `?${query}` : "";
}

/** The chat's own query: every param that is not a panel survives — `session`
 *  above all, or leaving a panel would drop the archived session being read. */
export function chatTabSearch(search: string): string {
  return chatSearchOf(search);
}

/** The same panel, file and session, with the panel owning the whole view. */
export function expandedPanelSearch(search: string): string {
  return withQuery(buildAgentV2RouteSearchParams(new URLSearchParams(search), { layout: "full" }));
}

/** A split (not expanded) tab of the same chat and session as `chatPath`. */
function isTabOfChat(tabPath: string, chatPath: string): boolean {
  const [pathname, query = ""] = tabPath.split("?");
  const [chatPathname, chatQuery = ""] = chatPath.split("?");
  return (
    pathname === chatPathname &&
    chatTabSearch(query) === chatTabSearch(chatQuery) &&
    readAgentV2RouteState(new URLSearchParams(query)).layout !== "full"
  );
}

interface PanelTabExpansionOptions {
  /** The panel on screen right now (the page's mode, not only the URL's). */
  mode: AgentV2RouteMode;
  /** A phone or an embedded chat has no tab strip, so neither expands. */
  tabStripAvailable: boolean;
  taskTitle: string;
  canLeaveVideoMode: () => Promise<boolean>;
}

/**
 * "Open in new tab" for a chat panel, and "Back to chat" from the tab it opened.
 * Expanding points the current tab back at the bare chat and opens the panel as
 * a new active tab; the route-sync hook then navigates once, to that tab.
 */
export function usePanelTabExpansion(options: PanelTabExpansionOptions) {
  const { pathname, search } = useLocation();
  return panelTabActions({ ...options, pathname, search });
}

/** The page's current address plus the options: everything the controls need, so they test without a router. */
export function panelTabActions({
  pathname,
  search,
  mode,
  tabStripAvailable,
  taskTitle,
  canLeaveVideoMode,
}: PanelTabExpansionOptions & { pathname: string; search: string }) {
  const fullView = tabStripAvailable && readAgentV2RouteState(new URLSearchParams(search)).layout === "full";
  const canExpand = tabStripAvailable && !fullView && isExpandablePanelMode(mode);

  const openPanelInTab = async () => {
    // Every other way out of a panel waits for the video canvas to flush; so does this one.
    if (!(await canLeaveVideoMode())) return;
    const chat = tabTargetForRoute(pathname, chatTabSearch(search), taskTitle);
    const expanded = tabTargetForRoute(pathname, expandedPanelSearch(search));
    const { tabs, retargetTab, openTab } = useTabsStore.getState();
    // The tab showing this split, found by its address: after the await another
    // tab may be active, and a second click must not retarget the new panel tab.
    const source = tabs.find((tab) => tab.path === `${pathname}${search}`);
    if (source) retargetTab(source.id, chat);
    openTab(expanded);
  };

  const backToChat = async () => {
    if (!(await canLeaveVideoMode())) return;
    const chat = tabTargetForRoute(pathname, chatTabSearch(search), taskTitle);
    const { tabs, activateTab, openTab } = useTabsStore.getState();
    // The chat's own tab may have opened a split panel since; that is still its tab.
    const home = tabs.find((tab) => tab.path === chat.path) ?? tabs.find((tab) => isTabOfChat(tab.path, chat.path));
    if (home) activateTab(home.id);
    else openTab(chat);
  };

  return {
    fullView,
    /** The preview header carries its own expand control. */
    previewActionProps: canExpand ? { onOpenInTab: openPanelInTab } : {},
    toolbarProps: fullView
      ? { onBackToChat: backToChat }
      : canExpand && mode !== "preview"
        ? { onOpenInTab: openPanelInTab }
        : {},
  };
}
