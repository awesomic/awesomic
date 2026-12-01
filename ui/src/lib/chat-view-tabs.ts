// Relative imports (not @/) so bun test resolves them; the tabs store imports this module's callers.
import type { LayoutNode, PaneNode } from "../stores/tabs-layout";
import { panesOf, shownPanes } from "../stores/tabs-layout";
import type { TabDescriptor, TabTarget } from "../stores/tabs-store";
import {
  type AgentV2RouteLayout,
  type AgentV2RouteMode,
  type AgentV2RouteState,
  type AgentV2RouteWrite,
  buildAgentV2RouteSearchParams,
  isExpandablePanelMode,
  readAgentV2RouteState,
} from "./agent-v2-route-state";
import { clampPanelFraction, pinnedDefaultFraction } from "./split-view-resize";

/**
 * A chat's views (Preview, Files, Video Studio, …) as tabs of their own. In the
 * tab workspace on a desktop, a view does not split the chat page: it opens as
 * its own tab, in a pane beside the chat's. Pure helpers only — the chat page's
 * routing hook and the tabs store do the work.
 */

const CHAT_TASK_PATH = /^\/(?:tasks|agent-v2|inbox)\/[^/]+$/;

/** The chat's split defaults, as the in-page split sized them: the chat keeps 440px. */
const CHAT_DEFAULT_PX = 440;
const CHAT_MIN_PX = 360;
const VIEW_MIN_PX = 400;

function withQuery(params: URLSearchParams): string {
  const query = params.toString();
  return query ? `?${query}` : "";
}

/**
 * Marks a view that opened as a tab of its own — fullscreen from a split — rather than as an inner tab
 * of its chat's split. The mark is part of the address, so the tab is never taken for the chat's own view.
 */
const STANDALONE_VIEW_PARAM = "standalone";

/** Whether this view opened as a tab of its own. */
export function isStandaloneViewSearch(search: string): boolean {
  return new URLSearchParams(search).get(STANDALONE_VIEW_PARAM) === "1";
}

/** The same view, as a tab of its own. */
export function standaloneViewSearch(search: string): string {
  const params = new URLSearchParams(search);
  params.set(STANDALONE_VIEW_PARAM, "1");
  return `?${params.toString()}`;
}

/**
 * A view's address as a tab of its own, reading `sessionId` instead of the chat's session when one is given:
 * a result card of an archived session opens its file from that session, not from the one the chat shows now.
 */
export function standaloneViewPath(viewPath: string, sessionId?: string | null): string {
  const [pathname, search] = splitPath(viewPath);
  const params = new URLSearchParams(search);
  if (sessionId) params.set("session", sessionId);
  return `${pathname}${standaloneViewSearch(`?${params.toString()}`)}`;
}

/** The chat's own query: every param that is not a view survives — `session` above all. */
export function chatSearchOf(search: string): string {
  return withQuery(buildAgentV2RouteSearchParams(new URLSearchParams(search), { mode: "chat", filePath: null }));
}

/**
 * Whether this chat page hands its views to tabs beside it rather than splitting
 * itself: only a desktop chat in a pane of the tab workspace. A phone, an
 * embedded chat and the shell-less route keep the in-page split, and a view tab
 * is the view itself. An upright iPad (`tabletCompact`) keeps it too: a pane
 * beside the chat would leave each a phone-width column, so the page opens the
 * view over the chat instead.
 */
export function shouldHoistPanels(input: {
  inPane: boolean;
  mobileViewport: boolean;
  tabletCompact: boolean;
  embedded: boolean;
  layout: AgentV2RouteLayout;
}): boolean {
  return input.inPane && !input.mobileViewport && !input.tabletCompact && !input.embedded && input.layout !== "full";
}

function splitPath(path: string): [string, string] {
  const index = path.indexOf("?");
  return index < 0 ? [path, ""] : [path.slice(0, index), path.slice(index)];
}

/** Which chat a tab's address belongs to and what it shows; null for any other page. */
export function chatViewOfPath(path: string): { chatPath: string; state: AgentV2RouteState; full: boolean } | null {
  const [pathname, search] = splitPath(path);
  if (!CHAT_TASK_PATH.test(pathname)) return null;
  const state = readAgentV2RouteState(new URLSearchParams(search));
  return { chatPath: `${pathname}${chatSearchOf(search)}`, state, full: state.layout === "full" };
}

/** One address, whatever order its params were written in. */
function canonicalPath(path: string): string {
  const [pathname, search] = splitPath(path);
  const params = [...new URLSearchParams(search).entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `${pathname}?${new URLSearchParams(params).toString()}`;
}

type TabsView = { layout: LayoutNode | null; tabs: readonly TabDescriptor[] };

function paneWhere(layout: LayoutNode | null, tabs: readonly TabDescriptor[], match: (path: string) => boolean) {
  const byId = new Map(tabs.map((tab) => [tab.id, tab] as const));
  return (
    panesOf(layout).find((pane) => {
      const tab = byId.get(pane.tabId);
      return tab ? match(tab.path) : false;
    }) ?? null
  );
}

/** The pane showing the chat itself. */
export function chatPaneOf(layout: TabsView["layout"], tabs: TabsView["tabs"], chatPath: string): PaneNode | null {
  return paneWhere(layout, tabs, (path) => {
    const view = chatViewOfPath(path);
    return view !== null && !view.full && view.chatPath === chatPath;
  });
}

/**
 * Whether a full-view tab follows its chat's session stream instead of opening
 * its own: only while the chat is on screen. A window that draws one pane at a
 * time (a phone, an upright iPad) keeps the split in its layout but hides the
 * chat's pane, and a hidden page drops its stream, so the view must stream
 * itself there or its live updates stop.
 */
export function viewTabFollowsChat(
  input: TabsView & { chatPath: string; fullViewInPane: boolean; focusedPaneId: string | null; singlePane: boolean },
): boolean {
  if (!input.fullViewInPane) return false;
  const chatPane = chatPaneOf(input.layout, input.tabs, input.chatPath);
  if (!chatPane) return false;
  return shownPanes(input.layout, input.focusedPaneId, input.singlePane).some((pane) => pane.id === chatPane.id);
}

/** The pane showing one of the chat's views: the chat's one companion slot. */
export function companionPaneOf(layout: TabsView["layout"], tabs: TabsView["tabs"], chatPath: string): PaneNode | null {
  return paneWhere(layout, tabs, (path) => {
    const view = chatViewOfPath(path);
    return view?.full === true && view.chatPath === chatPath;
  });
}

/**
 * The address of the chat's companion pane, so the composer knows which artifact
 * sits beside it. A string, so a store selector can return it without re-rendering
 * on every unrelated tab change; `chatViewOfPath` reads it.
 */
export function companionPathOf(layout: TabsView["layout"], tabs: TabsView["tabs"], chatPath: string): string | null {
  const pane = companionPaneOf(layout, tabs, chatPath);
  return pane ? (tabs.find((item) => item.id === pane.tabId)?.path ?? null) : null;
}

const VIEW_TAB_LABELS: Partial<Record<AgentV2RouteMode, string>> = {
  preview: "Preview",
  files: "Files",
  app: "App",
  server: "Server",
  video: "Video Studio",
  settings: "Settings",
  skills: "Skills",
};

/** What an inner tab of a chat's split reads: the view's name, whatever file or project it shows. */
export function viewTabLabel(path: string): { mode: AgentV2RouteMode; label: string } {
  const mode = chatViewOfPath(path)?.state.mode ?? "preview";
  return { mode, label: VIEW_TAB_LABELS[mode] ?? "Preview" };
}

/** `Preview · Launch page`, `home.html · Launch page`: the view, then the chat it belongs to. */
export function viewTabTitle(state: Pick<AgentV2RouteState, "mode" | "filePath">, chatTitle: string | null): string {
  const label = state.filePath?.split("/").pop() || VIEW_TAB_LABELS[state.mode] || "Preview";
  const chat = chatTitle?.trim();
  return chat ? `${label} · ${chat}` : label;
}

/**
 * The tab of one of the chat's views: the chat's own address (its session kept)
 * plus the view, its params and the full layout. Null for a mode that is no view
 * of the chat (the chat itself, the project's chat list, the retired canvas).
 */
export function viewTabTarget(chatPath: string, next: AgentV2RouteWrite, chatTitle: string | null): TabTarget | null {
  const [pathname, search] = splitPath(chatPath);
  const withView = buildAgentV2RouteSearchParams(new URLSearchParams(search), { ...next, layout: "split" });
  const state = readAgentV2RouteState(withView);
  if (!isExpandablePanelMode(state.mode)) return null;
  // Layout last, as the expanded panels always wrote it, so one view keeps one address.
  const full = buildAgentV2RouteSearchParams(withView, { layout: "full" });
  return {
    kind: state.mode === "files" ? "file" : "preview",
    path: `${pathname}${withQuery(full)}`,
    title: viewTabTitle(state, chatTitle),
  };
}

export type ViewOpenDecision =
  /** The view is on screen already. */
  | { kind: "focus"; tabId: string; paneId: string; navigate?: string }
  /**
   * Open `path` beside the chat. When another view of the chat is beside it already, the new view becomes
   * another inner tab of that slot (`replacePaneId` is the slot's pane): the other view stays, one tab over.
   * `tabId` is set when the chat already has a tab for the view: it is shown, not opened a second time.
   */
  | { kind: "beside"; path: string; replacePaneId: string | null; tabId?: string; navigate?: string };

/**
 * The chat's tab for the view an address names, if it has one. A chat has one tab per view: the address's
 * own file or project is a detail of that tab, so Preview of another file is still the Preview it has.
 */
export function findViewTab(tabs: TabsView["tabs"], chatPath: string, targetPath: string): TabDescriptor | undefined {
  const target = canonicalPath(targetPath);
  const exact = tabs.find((tab) => canonicalPath(tab.path) === target);
  if (exact) return exact;
  const mode = chatViewOfPath(targetPath)?.state.mode;
  return tabs.find((tab) => {
    const view = chatViewOfPath(tab.path);
    return view?.full === true && view.chatPath === chatPath && view.state.mode === mode;
  });
}

/**
 * Where a view of the chat goes when the chat asks for it. A view the chat already has a tab for is
 * focused (or swapped into the slot), never opened twice. `reuse` is a plain "open this view" (a header
 * button, the launcher): it leaves the tab on whatever file it shows; without it the address is a
 * specific request (a file chip, a version) and the tab is pointed at it (`navigate`).
 */
export function resolveViewOpen(
  input: TabsView & { chatPath: string; targetPath: string; reuse?: boolean },
): ViewOpenDecision {
  const { layout, tabs, chatPath, targetPath, reuse = false } = input;
  const existing = findViewTab(tabs, chatPath, targetPath);
  const navigate =
    existing && !reuse && canonicalPath(existing.path) !== canonicalPath(targetPath) ? targetPath : undefined;
  const shown = existing ? panesOf(layout).find((pane) => pane.tabId === existing.id) : undefined;
  if (existing && shown)
    return { kind: "focus", tabId: existing.id, paneId: shown.id, ...(navigate ? { navigate } : {}) };
  const companion = companionPaneOf(layout, tabs, chatPath);
  if (existing)
    return {
      kind: "beside",
      path: existing.path,
      replacePaneId: companion?.id ?? null,
      tabId: existing.id,
      ...(navigate ? { navigate } : {}),
    };
  return { kind: "beside", path: targetPath, replacePaneId: companion?.id ?? null };
}

/**
 * The chat's share of a split it makes for a view: what the in-page split gave
 * the chat (440px, or the width the person last dragged it to), within both
 * sides' minimums. `storedViewFraction` is that split's saved view share.
 */
export function chatSplitRatio(paneWidthPx: number, storedViewFraction: number | null): number {
  if (!Number.isFinite(paneWidthPx) || paneWidthPx <= 0) return 0.5;
  const desired = storedViewFraction ?? pinnedDefaultFraction(paneWidthPx, { leftPx: CHAT_DEFAULT_PX }) ?? 0.5;
  return 1 - clampPanelFraction(paneWidthPx, desired, CHAT_MIN_PX, VIEW_MIN_PX);
}

/** The chat the active tab belongs to: the tab itself, or the chat tab one of its views opened from. */
export function focusedChatTabId(tabs: TabsView["tabs"], activeTabId: string | null): string | null {
  const active = activeTabId ? tabs.find((tab) => tab.id === activeTabId) : undefined;
  const view = active ? chatViewOfPath(active.path) : null;
  if (!active || !view) return null;
  if (!view.full) return active.id;
  return (
    tabs.find((tab) => {
      const candidate = chatViewOfPath(tab.path);
      return candidate !== null && !candidate.full && candidate.chatPath === view.chatPath;
    })?.id ?? null
  );
}

/**
 * The views that ride on their chat's tab: a chat's Preview or Files tab, while the chat's own tab is
 * open, is part of that chat's one tab in the strip — the chat and its view are one split, not two tabs.
 * Maps each such view tab to its chat tab. A view whose chat is not open keeps its own tab.
 */
export function viewTabOwners(tabs: TabsView["tabs"]): Map<string, string> {
  const chats = new Map<string, string>();
  for (const tab of tabs) {
    const view = chatViewOfPath(tab.path);
    if (view && !view.full && !chats.has(view.chatPath)) chats.set(view.chatPath, tab.id);
  }
  const owners = new Map<string, string>();
  for (const tab of tabs) {
    const view = chatViewOfPath(tab.path);
    const owner = view?.full ? chats.get(view.chatPath) : undefined;
    if (owner) owners.set(tab.id, owner);
  }
  return owners;
}

/**
 * The view each split chat's chip shows as its second half: the chat's view that has a pane, on screen or
 * parked with the chat, as a browser's split tab names both of its sides. Maps the chat's tab to that
 * view's tab. A chat's other open views have no half: they are only inner tabs of the split. When more than
 * one view has a pane, the active one speaks for the chat.
 */
export function splitViewTabs(
  layouts: readonly (LayoutNode | null)[],
  owners: ReadonlyMap<string, string>,
  activeTabId: string | null,
): Map<string, string> {
  const views = new Map<string, string>();
  for (const layout of layouts) {
    for (const pane of panesOf(layout)) {
      const owner = owners.get(pane.tabId);
      if (!owner) continue;
      if (!views.has(owner) || pane.tabId === activeTabId) views.set(owner, pane.tabId);
    }
  }
  return views;
}

/**
 * The views of a chat, moved to the session the chat has moved to: a view belongs to a chat by its address,
 * session included, so a chat that changes session would otherwise lose its views.
 */
export function followChatSession(tabs: readonly TabDescriptor[], fromChatPath: string, toChatPath: string) {
  const session = new URLSearchParams(splitPath(toChatPath)[1]).get("session");
  return tabs.map((tab) => {
    const view = chatViewOfPath(tab.path);
    if (!view?.full || view.chatPath !== fromChatPath) return tab;
    const [pathname, search] = splitPath(tab.path);
    const params = new URLSearchParams(search);
    if (session === null) params.delete("session");
    else params.set("session", session);
    return { ...tab, path: `${pathname}${withQuery(params)}` };
  });
}
