import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { chatViewOfPath, followChatSession, viewTabOwners } from "../lib/chat-view-tabs";
import { localStateStorage, STORAGE_KEYS } from "../lib/storage-keys";
import { uuid } from "../utils/uuid";
import { registerAuthenticatedStateReset } from "./authenticated-state-registry";
import { fallbackTabTitle, normalizeTabTarget, validTab } from "./tab-descriptor";
import { DRAFT_KEY, NO_PROJECT_KEY } from "./tab-project-filter";
import {
  type DropEdge,
  findPane,
  insertPane,
  type LayoutNode,
  MAX_PANES,
  movePaneInLayout,
  type PaneNode,
  paneOfTab,
  panesOf,
  parseLayout,
  pruneLayout,
  removePane,
  setPaneTab,
  setSplitRatio,
  settleParked,
} from "./tabs-layout";

export type TabKind = "chat" | "file" | "preview" | "link" | "browser";
export type TabTarget = {
  kind: TabKind;
  path: string;
  title?: string;
  /** The tab this one was opened from: closing it returns there, as a browser returns to a tab's opener. */
  openedFrom?: string;
};
export type TabDescriptor = TabTarget & { id: string; title: string };

/** How the router should reach the newly active tab: a tab switch is a new
 *  history entry; moving focus between visible panes is not. */
export type ActivationMode = "push" | "replace";

interface TabsState {
  tabs: TabDescriptor[];
  activeTabId: string | null;
  activationSeq: number;
  activationMode: ActivationMode;
  /** The window's panes. Always holds the active tab once any tab exists. */
  layout: LayoutNode | null;
  /** The pane holding the active tab; it receives a tab activated from the strip. */
  focusedPaneId: string | null;
  /**
   * Splits that are not on screen: a tab belongs to the arrangement it was left
   * in, so switching to another tab parks the window's split and switching back
   * brings it back (a chat with its Preview beside it, as the person left it).
   * Only arrangements of two or more panes are kept, and no tab is in both a
   * parked split and the window's layout.
   */
  parkedLayouts: LayoutNode[];
  /**
   * `background` adds the tab beside the current one without switching to it (middle-click).
   * `keepActive` does the same even when no tab is open yet: something the person did not
   * ask for (a tab their agent opened) never takes the window.
   */
  openTab: (tab: TabTarget, options?: { background?: boolean; keepActive?: boolean }) => void;
  /** Opens (or finds) a tab and puts it beside the focused pane. */
  openTabInSplit: (tab: TabTarget, edge: Exclude<DropEdge, "center">) => void;
  /**
   * Opens (or finds) a tab beside the anchor tab's pane: a pane already showing
   * it is focused; else it swaps into `replacePaneId`; else the anchor's pane
   * splits on `edge` (right by default), the anchor keeping `ratio` of it; with
   * no room left it opens in the anchor's pane, like a tab switch. `focus: false`
   * leaves the active tab and focused pane where they are and claims no activation,
   * unless it replaces the active tab's pane: the new tab is then the active one there.
   */
  openTabBeside: (
    tab: TabTarget,
    anchorTabId: string,
    options?: { replacePaneId?: string | null; edge?: "right" | "bottom"; focus?: boolean; ratio?: number },
  ) => void;
  retargetTab: (id: string, tab: TabTarget) => void;
  /** Points a tab at a new address without activating it — a pane navigating itself. */
  navigateTab: (id: string, tab: TabTarget) => void;
  /** Closes a tab; a guarded kind may ask first (`confirmed` skips the question). */
  closeTab: (id: string, options?: { confirmed?: boolean; withChat?: boolean }) => void;
  closeOtherTabs: (id: string, only?: ReadonlySet<string>) => void;
  activateTab: (id: string) => void;
  reorderTab: (fromIndex: number, toIndex: number) => void;
  /** Renames a tab in place — a page that learned its own title. */
  retitleTab: (id: string, title: string) => void;
  syncRouteTab: (tab: TabTarget) => void;
  /** Drops a tab onto a pane: beside it on an edge, or into it at the centre. */
  dropTab: (tabId: string, paneId: string, edge: DropEdge) => void;
  focusPane: (paneId: string) => void;
  /**
   * Shows another tab in a pane: a chat's inner tabs switch its view pane this way. The pane keeps its
   * place and its id, so the window has no new place to go Back to.
   */
  switchPaneTab: (paneId: string, tabId: string) => void;
  /** Takes a pane out of the window; its tab stays in the strip. */
  closePane: (paneId: string) => void;
  /**
   * Closes every view of a chat (its Preview, Files…) and with them the split they were shown in; the chat
   * stays. The views' pages are asked first by `closeChatViews`, which is what a person's close goes through.
   */
  closeViews: (ownerId: string) => void;
  /**
   * Carries a pane onto another: on an edge it moves there (same pane, same
   * tab); at the centre the two panes swap tabs. Focus follows the moved tab.
   * Unlike `dropTab`, whose centre replaces the target's tab, nothing leaves the screen.
   */
  movePane: (paneId: string, targetPaneId: string, edge: DropEdge) => void;
  /**
   * Puts a pane back in the strip: the pane closes (as `closePane`) and its tab
   * moves to just before the chip at `beforeIndex` (tabs.length = the end);
   * without an index it keeps its place.
   */
  unsplitPane: (paneId: string, beforeIndex?: number) => void;
  resizeSplit: (splitId: string, ratio: number) => void;
  projectFilter: string | null;
  routePath: string | null;
  shownChips: readonly string[] | null;
  setShownChips: (chipIds: readonly string[] | null) => void;
  setProjectFilter: (projectId: string | null) => void;
  chooseProjectFilter: (projectId: string | null, keys: ReadonlyMap<string, string>) => boolean;
  noteRouteProject: (path: string, projectKey: string | undefined) => void;
}

/**
 * Where a tab opened from another goes in the strip: right after its opener, and after the tabs that
 * opener opened before it, as a browser opens a link's tab beside the page. With no opener it goes last.
 */
function insertAfterOpener(tabs: TabDescriptor[], tab: TabDescriptor): TabDescriptor[] {
  const openerIndex = tab.openedFrom ? tabs.findIndex((item) => item.id === tab.openedFrom) : -1;
  if (openerIndex < 0) return [...tabs, tab];
  let at = openerIndex + 1;
  while (at < tabs.length && tabs[at]?.openedFrom === tab.openedFrom) at += 1;
  return [...tabs.slice(0, at), tab, ...tabs.slice(at)];
}

type LayoutState = Pick<TabsState, "tabs" | "activeTabId" | "layout" | "focusedPaneId" | "parkedLayouts">;

/**
 * The pane a window starts with. A fixed id, so the page the shell rendered
 * before the first tab existed keeps its React tree when that tab arrives.
 */
export const FIRST_PANE_ID = "pane-main";

const newPane = (tabId: string): PaneNode => ({ type: "pane", id: `pane-${uuid()}`, tabId });

/**
 * The one invariant every reducer leans on: once a tab exists, the window has
 * panes, the active tab is in exactly one of them, and that pane is the focused
 * one. A tab activated from the strip that no pane shows yet takes the window
 * the way a browser window shows the tab you click: the split on screen is
 * parked, and the tab appears in the split it was left in (its chat with its
 * Preview beside it), or alone when it was left alone.
 */
function withLayout<T extends Partial<LayoutState>>(previous: LayoutState, next: T): T & LayoutState {
  const merged = { ...previous, ...next };
  const { tabs, activeTabId } = merged;
  const tabIds = new Set(tabs.map((tab) => tab.id));
  let layout = pruneLayout(merged.layout, tabIds);
  let focusedPaneId = merged.focusedPaneId;
  let parked = merged.parkedLayouts ?? [];
  if (!activeTabId || !tabIds.has(activeTabId)) {
    return {
      ...merged,
      layout: tabs.length === 0 ? null : layout,
      focusedPaneId: tabs.length === 0 ? null : focusedPaneId,
      parkedLayouts: settleParked(parked, layout, tabIds),
    };
  }
  const holder = paneOfTab(layout, activeTabId);
  if (holder) {
    return { ...merged, layout, focusedPaneId: holder.id, parkedLayouts: settleParked(parked, layout, tabIds) };
  }
  const leaving = (focusedPaneId && findPane(layout, focusedPaneId)) || panesOf(layout)[0];
  const restored = settleParked(parked, null, tabIds).find((split) => paneOfTab(split, activeTabId));
  if (restored) {
    // Park what is on screen, bring back what the tab was left in.
    if (layout && panesOf(layout).length > 1) parked = [...parked, layout];
    layout = restored;
    focusedPaneId = paneOfTab(restored, activeTabId)?.id ?? null;
  } else if (leaving && layout && panesOf(layout).length > 1) {
    parked = [...parked, layout];
    const pane: PaneNode = newPane(activeTabId);
    layout = pane;
    focusedPaneId = pane.id;
  } else {
    // One pane (or none yet): the tab takes it, so the page keeps its tree.
    const pane: PaneNode = { type: "pane", id: leaving?.id ?? FIRST_PANE_ID, tabId: activeTabId };
    layout = pane;
    focusedPaneId = pane.id;
  }
  return { ...merged, layout, focusedPaneId, parkedLayouts: settleParked(parked, layout, tabIds) };
}

function sanitizePersisted(value: unknown): Omit<LayoutState, never> & { activationSeq: number } {
  const empty = { tabs: [], activeTabId: null, activationSeq: 0, layout: null, focusedPaneId: null, parkedLayouts: [] };
  if (!value || typeof value !== "object") return empty;
  const source = value as {
    tabs?: unknown;
    activeTabId?: unknown;
    activationSeq?: unknown;
    layout?: unknown;
    focusedPaneId?: unknown;
    parkedLayouts?: unknown;
    splitTabId?: unknown;
  };
  const tabs = Array.isArray(source.tabs)
    ? source.tabs
        .filter(validTab)
        .map((tab) => ({ ...tab, title: tab.title?.trim() || fallbackTabTitle(tab.kind, tab.path) }))
    : [];
  const activeTabId =
    typeof source.activeTabId === "string" && tabs.some((tab) => tab.id === source.activeTabId)
      ? source.activeTabId
      : (tabs[0]?.id ?? null);
  let layout = parseLayout(source.layout);
  // Before panes, a window held one extra tab pinned on the right.
  if (
    !layout &&
    activeTabId &&
    typeof source.splitTabId === "string" &&
    source.splitTabId !== activeTabId &&
    tabs.some((tab) => tab.id === source.splitTabId)
  ) {
    const main = newPane(activeTabId);
    layout = insertPane(main, main.id, "right", newPane(source.splitTabId), `split-${uuid()}`);
  }
  const state = withLayout(empty, {
    tabs,
    activeTabId,
    layout,
    focusedPaneId: typeof source.focusedPaneId === "string" ? source.focusedPaneId : null,
    parkedLayouts: Array.isArray(source.parkedLayouts)
      ? source.parkedLayouts.flatMap((value) => parseLayout(value) ?? [])
      : [],
  });
  return { ...state, activationSeq: typeof source.activationSeq === "number" ? source.activationSeq : 0 };
}

/** A chat's address without its query: the chat a view belongs to, whatever session it shows. */
const chatPathname = (path: string): string => path.split("?")[0] ?? path;

/** A chat moved to another session of the same chat takes its views along (`followChatSession`); no other move does. */
function withViewsFollowing(
  tabs: TabDescriptor[],
  previousPath: string | undefined,
  nextPath: string,
): TabDescriptor[] {
  const left = previousPath ? chatViewOfPath(previousPath) : null;
  const arrived = chatViewOfPath(nextPath);
  if (!left || left.full || !arrived || arrived.full || left.chatPath === arrived.chatPath) return tabs;
  if (chatPathname(arrived.chatPath) !== chatPathname(left.chatPath)) return tabs;
  return followChatSession(tabs, left.chatPath, arrived.chatPath);
}

function layoutOf(state: LayoutState): LayoutState {
  return {
    tabs: state.tabs,
    activeTabId: state.activeTabId,
    layout: state.layout,
    focusedPaneId: state.focusedPaneId,
    parkedLayouts: state.parkedLayouts,
  };
}

/** A tab placed into the window by a drop or a split command. */
function placeTab(state: TabsState, tabId: string, paneId: string, edge: DropEdge): Partial<TabsState> | null {
  let layout = state.layout;
  const target = findPane(layout, paneId);
  if (!layout || !target || !state.tabs.some((tab) => tab.id === tabId)) return null;
  const source = paneOfTab(layout, tabId);
  if (edge === "center") {
    if (source?.id === target.id) return null;
    if (source) layout = removePane(layout, source.id) ?? layout;
    layout = setPaneTab(layout, target.id, tabId);
    return { layout, focusedPaneId: target.id, activeTabId: tabId };
  }
  if (source) {
    if (source.id === target.id) {
      // A pane split by its own tab needs something to show on the other side:
      // the nearest tab no pane shows yet, as when a browser tab is torn off.
      if (panesOf(layout).length > 1) return null;
      const index = state.tabs.findIndex((tab) => tab.id === tabId);
      const others = state.tabs.filter((tab) => tab.id !== tabId);
      const neighbor = others[Math.min(index, others.length - 1)];
      if (!neighbor) return null;
      layout = setPaneTab(layout, target.id, neighbor.id);
    } else {
      layout = removePane(layout, source.id) ?? layout;
    }
  } else if (panesOf(layout).length >= MAX_PANES) {
    return null;
  }
  const pane = newPane(tabId);
  layout = insertPane(layout, target.id, edge, pane, `split-${uuid()}`);
  return { layout, focusedPaneId: pane.id, activeTabId: tabId };
}

/**
 * A tab kind that owns something outside the window (a browser tab is a real
 * tab on the project's computer) gets a say when it closes: `shouldConfirm`
 * may hold the close and ask the person itself (calling `closeTab` again with
 * `confirmed`), and `closed` hears every close that went through.
 */
export interface TabCloseGuard {
  shouldConfirm: (tab: TabDescriptor) => boolean;
  confirm: (tab: TabDescriptor) => void;
  closed: (tab: TabDescriptor) => void;
}

const closeGuards = new Map<TabKind, TabCloseGuard>();

export function registerTabCloseGuard(kind: TabKind, guard: TabCloseGuard): () => void {
  closeGuards.set(kind, guard);
  return () => {
    if (closeGuards.get(kind) === guard) closeGuards.delete(kind);
  };
}

/** Whether a drop of this tab onto that pane would change anything at all. */
export function canDropTab(state: Pick<TabsState, "tabs" | "layout">, tabId: string, paneId: string, edge: DropEdge) {
  return placeTab({ ...(state as TabsState) }, tabId, paneId, edge) !== null;
}

/** Whether carrying this pane onto that pane would change anything at all. */
export function canMovePane(state: Pick<TabsState, "layout">, paneId: string, targetPaneId: string, edge: DropEdge) {
  return !!state.layout && movePaneInLayout(state.layout, paneId, targetPaneId, edge, "probe") !== state.layout;
}

export const useTabsStore = create<TabsState>()(
  persist(
    (set, get) => ({
      tabs: [],
      activeTabId: null,
      activationSeq: 0,
      activationMode: "push",
      layout: null,
      focusedPaneId: null,
      parkedLayouts: [],
      projectFilter: null,
      routePath: null,
      shownChips: null,
      openTab: (input, options) =>
        set((state) => {
          const target = normalizeTabTarget(input);
          if (!target) return state;
          const existing = state.tabs.find((tab) => tab.path === target.path);
          // With no tab open there is nothing to stay on, so the first tab opens in front —
          // unless the person did not open it at all.
          if (options?.keepActive || (options?.background && state.tabs.length > 0)) {
            // Like a browser's middle-click: the tab appears, the person stays where they are.
            if (existing) return state;
            return { ...state, tabs: insertAfterOpener(state.tabs, { id: `${target.kind}-${uuid()}`, ...target }) };
          }
          if (existing)
            return withLayout(layoutOf(state), {
              tabs: state.tabs.map((tab) => (tab.id === existing.id ? { ...tab, ...target } : tab)),
              activeTabId: existing.id,
              activationSeq: state.activationSeq + 1,
              activationMode: "push" as const,
            });
          const tab = { id: `${target.kind}-${uuid()}`, ...target };
          return withLayout(layoutOf(state), {
            tabs: insertAfterOpener(state.tabs, tab),
            activeTabId: tab.id,
            activationSeq: state.activationSeq + 1,
            activationMode: "push" as const,
          });
        }),
      openTabInSplit: (input, edge) =>
        set((state) => {
          const target = normalizeTabTarget(input);
          if (!target || !state.focusedPaneId) return state;
          const existing = state.tabs.find((tab) => tab.path === target.path);
          const tab = existing ?? { id: `${target.kind}-${uuid()}`, ...target };
          const withTab = existing ? state : { ...state, tabs: [...state.tabs, tab] };
          const placed = placeTab(withTab, tab.id, state.focusedPaneId, edge);
          // Out of room for another pane: the tab still opens, in the focused pane.
          return withLayout(layoutOf(withTab), {
            tabs: withTab.tabs,
            ...(placed ?? { activeTabId: tab.id }),
            activationSeq: state.activationSeq + 1,
            activationMode: "push" as const,
          });
        }),
      openTabBeside: (input, anchorTabId, options) =>
        set((state) => {
          const target = normalizeTabTarget(input);
          if (!target) return state;
          const focus = options?.focus ?? true;
          const claim = { activationSeq: state.activationSeq + 1, activationMode: "push" as const };
          const existing = state.tabs.find((tab) => tab.path === target.path);
          const shown = existing ? paneOfTab(state.layout, existing.id) : null;
          if (existing && shown) {
            // On screen already: focusing it is no new place to go Back to.
            if (!focus || state.activeTabId === existing.id) return state;
            return withLayout(layoutOf(state), {
              activeTabId: existing.id,
              focusedPaneId: shown.id,
              ...claim,
              activationMode: "replace" as const,
            });
          }
          const tab = existing ?? { id: `${target.kind}-${uuid()}`, ...target };
          const tabs = existing
            ? state.tabs.map((item) => (item.id === existing.id ? { ...item, ...target } : item))
            : [...state.tabs, tab];
          const withTab = { ...state, tabs };
          const anchor = paneOfTab(state.layout, anchorTabId);
          const replace = options?.replacePaneId ? findPane(state.layout, options.replacePaneId) : null;
          const edge = options?.edge ?? "right";
          const placed = replace
            ? placeTab(withTab, tab.id, replace.id, "center")
            : anchor
              ? placeTab(withTab, tab.id, anchor.id, edge)
              : null;
          if (placed) {
            let layout = placed.layout ?? null;
            if (layout && !replace && options?.ratio !== undefined && placed.focusedPaneId) {
              const parentOf = (node: LayoutNode, paneId: string): string | null => {
                if (node.type === "pane") return null;
                if ([node.a, node.b].some((side) => side.type === "pane" && side.id === paneId)) return node.id;
                return parentOf(node.a, paneId) ?? parentOf(node.b, paneId);
              };
              const splitId = parentOf(layout, placed.focusedPaneId);
              // The anchor is the split's first side on the right and bottom edges.
              if (splitId) layout = setSplitRatio(layout, splitId, options.ratio);
            }
            // Unfocused, the active tab and focused pane stay put — unless the
            // active tab is the one being replaced. Then the new tab is what the
            // focused pane shows, so it becomes the active tab there, and the
            // window's address has to follow it: the focused pane renders the
            // window's location, so without the claim it would keep showing the
            // tab it just lost (as `retarget` does via activateTab).
            //
            // The anchor stays on screen beside the view, so the view is no new
            // place to go Back to: the claim replaces the window's entry. A push
            // here would leave two identical entries once the person clicks back
            // into the chat or closes the view (both replace), and their first
            // Back would do nothing.
            const anchorStays = !(replace && replace.tabId === anchorTabId);
            const beside = { ...claim, activationMode: anchorStays ? ("replace" as const) : claim.activationMode };
            const stay =
              replace && replace.tabId === state.activeTabId
                ? { activeTabId: tab.id, focusedPaneId: state.focusedPaneId, ...beside }
                : { activeTabId: state.activeTabId, focusedPaneId: state.focusedPaneId };
            return withLayout(layoutOf(withTab), { tabs, ...placed, layout, ...(focus ? beside : stay) });
          }
          // No room beside the anchor: it opens in the anchor's pane, and the
          // anchor leaves the screen, so the window has somewhere new to be.
          if (anchor && state.layout)
            return withLayout(layoutOf(withTab), {
              tabs,
              layout: setPaneTab(state.layout, anchor.id, tab.id),
              activeTabId: tab.id,
              focusedPaneId: anchor.id,
              ...claim,
            });
          if (!focus) return { tabs };
          return withLayout(layoutOf(withTab), { tabs, activeTabId: tab.id, ...claim });
        }),
      // An async action that started in one tab owns its destination: the tab it
      // began in, not whichever tab is active when the request finally lands.
      // Its caller navigates (useTabOwnedNavigate), so this never bumps
      // activationSeq: a bump makes useTabRouteSync navigate to the same path a
      // second time, and the duplicate entry turns the chat's Back into a no-op.
      retargetTab: (id, input) =>
        set((state) => {
          const target = normalizeTabTarget(input);
          if (!target) return state;
          // The source tab was closed while the request was in flight. The
          // destination still has to surface, so open it as a fresh tab.
          if (!state.tabs.some((tab) => tab.id === id)) {
            const reopened = { id: `${target.kind}-${uuid()}`, ...target };
            return withLayout(layoutOf(state), { tabs: [...state.tabs, reopened], activeTabId: reopened.id });
          }
          const duplicate = state.tabs.find((tab) => tab.path === target.path && tab.id !== id);
          const moved = state.tabs
            .filter((tab) => tab.id !== duplicate?.id)
            .map((tab) => (tab.id === id ? { ...tab, ...target } : tab));
          return withLayout(layoutOf(state), {
            tabs: withViewsFollowing(moved, state.tabs.find((tab) => tab.id === id)?.path, target.path),
            activeTabId: id,
          });
        }),
      navigateTab: (id, input) =>
        set((state) => {
          const current = state.tabs.find((tab) => tab.id === id);
          const target = normalizeTabTarget(input);
          if (!current || !target || current.path === target.path) return state;
          // A chat keeps the name it already resolved; the route alone only knows "Chat".
          const title = current.kind === "chat" && target.kind === "chat" ? current.title : target.title;
          const moved = state.tabs.map((tab) => (tab.id === id ? { ...tab, ...target, title } : tab));
          return { tabs: withViewsFollowing(moved, current.path, target.path) };
        }),
      closeTab: (id, options) => {
        // The last chip stays: the window always has one. A chat's views are not chips, so a chat whose only
        // other tabs are its own views is the last chip.
        {
          const owners = viewTabOwners(get().tabs);
          if (!owners.has(id) && get().tabs.filter((tab) => !owners.has(tab.id)).length <= 1) return;
        }
        // A chat's views are part of its tab: they close with it.
        for (const [viewId, ownerId] of viewTabOwners(get().tabs)) {
          if (ownerId === id && get().tabs.length > 1) get().closeTab(viewId, { confirmed: true, withChat: true });
        }
        // A chat's view shown in its pane gives the pane to the chat's next view, if it has one: the
        // inner tab closes and the split stays, whether the split is on screen or parked with its chat.
        // Closing the last view closes the split with it.
        {
          const { tabs, layout, parkedLayouts } = get();
          const owners = viewTabOwners(tabs);
          const owner = owners.get(id);
          const layouts = [layout, ...parkedLayouts];
          const home = layouts.findIndex((node) => paneOfTab(node, id));
          const pane = home < 0 ? null : paneOfTab(layouts[home] ?? null, id);
          if (owner && pane && tabs.length > 1) {
            const siblings = tabs.filter((tab) => tab.id !== id && owners.get(tab.id) === owner);
            const from = tabs.findIndex((tab) => tab.id === id);
            const next = siblings.find((tab) => tabs.indexOf(tab) > from) ?? siblings[siblings.length - 1];
            // Only the views a person closes one by one: closing the chat takes them all, in any order.
            const shownAlready = next ? layouts.some((node) => paneOfTab(node, next.id)) : true;
            if (next && !shownAlready && !options?.withChat) {
              if (home === 0) get().switchPaneTab(pane.id, next.id);
              else
                set((state) => ({
                  parkedLayouts: state.parkedLayouts.map((node, at) =>
                    at === home - 1 ? setPaneTab(node, pane.id, next.id) : node,
                  ),
                }));
            }
          }
        }
        const closing = get().tabs.find((tab) => tab.id === id);
        const guard = closing ? closeGuards.get(closing.kind) : undefined;
        if (closing && guard && !options?.confirmed && get().tabs.length > 1 && guard.shouldConfirm(closing)) {
          guard.confirm(closing);
          return;
        }
        let closed = false;
        set((state) => {
          const index = state.tabs.findIndex((tab) => tab.id === id);
          if (index < 0) return state;
          if (state.tabs.length === 1) return state;
          closed = true;
          const closingTab = state.tabs[index];
          const tabs = state.tabs.filter((tab) => tab.id !== id);
          if (state.activeTabId !== id) return withLayout(layoutOf(state), { tabs });
          // A closed pane hands focus to the pane that takes its place; a closed
          // tab with no other pane hands it to its neighbour in the strip.
          const panes = panesOf(state.layout);
          const paneIndex = panes.findIndex((pane) => pane.tabId === id);
          const remainingPanes = panes.filter((pane) => pane.tabId !== id);
          const nextPane = paneIndex >= 0 ? remainingPanes[Math.min(paneIndex, remainingPanes.length - 1)] : undefined;
          // Without a pane to hand focus to, the neighbour in the strip: the next chip, else the one before.
          // A chat's views have no chip, so a view is never the neighbour; its chat is.
          const owned = viewTabOwners(tabs);
          const scope = state.shownChips?.filter((chipId) => chipId !== id) ?? [];
          const isChip = (tab: TabDescriptor) => !owned.has(tab.id) && (scope.length === 0 || scope.includes(tab.id));
          const chips = tabs.filter(isChip);
          const nextChip = tabs.slice(index).find(isChip) ?? [...tabs.slice(0, index)].reverse().find(isChip);
          const opener = tabs.find((tab) => tab.id === closingTab?.openedFrom && isChip(tab));
          const neighbor = nextPane
            ? tabs.find((tab) => tab.id === nextPane.tabId)
            : (opener ?? nextChip ?? chips[0] ?? tabs[Math.min(index, tabs.length - 1)]);
          return withLayout(layoutOf(state), {
            tabs,
            activeTabId: neighbor?.id ?? null,
            focusedPaneId: nextPane?.id ?? state.focusedPaneId,
            activationSeq: state.activationSeq + 1,
            // Focus moving to a pane already on screen is no new place to go Back to.
            activationMode: nextPane ? ("replace" as const) : ("push" as const),
          });
        });
        if (closed && closing) guard?.closed(closing);
      },
      closeOtherTabs: (id, only) => {
        const before = get().tabs;
        set((state) => {
          const keep = state.tabs.find((tab) => tab.id === id);
          if (!keep || state.tabs.length === 1) return state;
          // The kept tab's views stay with it. Its pane stays the window's pane, so its page is not remounted.
          const owners = viewTabOwners(state.tabs);
          const closes = (chipId: string) => chipId !== id && (!only || only.has(chipId));
          const kept = state.tabs.filter((tab) => !closes(owners.get(tab.id) ?? tab.id));
          const keptIds = new Set(
            kept.filter((tab) => tab.id === id || owners.get(tab.id) === id).map((tab) => tab.id),
          );
          const pane = paneOfTab(state.layout, id);
          const layout = state.layout ? pruneLayout(state.layout, keptIds) : null;
          return withLayout(
            { ...layoutOf(state), layout: pane ? layout : null, focusedPaneId: pane?.id ?? state.focusedPaneId },
            {
              tabs: kept,
              activeTabId: keep.id,
              activationSeq: state.activationSeq + (state.activeTabId === keep.id ? 0 : 1),
              activationMode: "push" as const,
            },
          );
        });
        const remaining = new Set(get().tabs.map((tab) => tab.id));
        for (const tab of before) if (!remaining.has(tab.id)) closeGuards.get(tab.kind)?.closed(tab);
      },
      reorderTab: (fromIndex, toIndex) =>
        set((state) => {
          if (fromIndex === toIndex) return state;
          if (fromIndex < 0 || fromIndex >= state.tabs.length) return state;
          if (toIndex < 0 || toIndex >= state.tabs.length) return state;
          const tabs = [...state.tabs];
          const [moved] = tabs.splice(fromIndex, 1);
          if (!moved) return state;
          tabs.splice(toIndex, 0, moved);
          // Order is the only thing that moves: which tab is active, which panes
          // show what and where the route points all stay as they were, so no
          // activation is claimed and nothing navigates.
          return { ...state, tabs };
        }),
      retitleTab: (id, title) =>
        set((state) => {
          const next = title.trim();
          const current = state.tabs.find((tab) => tab.id === id);
          if (!current || !next || current.title === next) return state;
          return { tabs: state.tabs.map((tab) => (tab.id === id ? { ...tab, title: next } : tab)) };
        }),
      activateTab: (id) =>
        set((state) =>
          state.tabs.some((tab) => tab.id === id)
            ? withLayout(layoutOf(state), {
                activeTabId: id,
                activationSeq: state.activationSeq + 1,
                activationMode: "push" as const,
              })
            : state,
        ),
      syncRouteTab: (input) =>
        set((state) => {
          const target = normalizeTabTarget(input);
          if (!target) return state;
          if (!state.activeTabId) {
            // Tabs can exist with none active only when something opened them without taking
            // the window (`keepActive`); they stay, and the window's own address joins them.
            const held = state.tabs.find((tab) => tab.path === target.path);
            const tab = held ?? { id: `${target.kind}-${uuid()}`, ...target };
            return withLayout(layoutOf(state), { tabs: held ? state.tabs : [...state.tabs, tab], activeTabId: tab.id });
          }
          const active = state.tabs.find((tab) => tab.id === state.activeTabId);
          if (active && active.kind === target.kind && active.path === target.path && active.title === target.title)
            return state;
          // The window moved to an address another tab already holds (Back across
          // a pane focus change, a sidebar link to a chat open elsewhere): that tab
          // becomes active, rather than the active one turning into its duplicate.
          // The window is already there, so this claims no activation.
          const holder =
            active?.path !== target.path
              ? state.tabs.find((tab) => tab.path === target.path && tab.id !== state.activeTabId)
              : undefined;
          if (holder) return withLayout(layoutOf(state), { activeTabId: holder.id });
          const tabs = state.tabs.map((tab) => (tab.id === state.activeTabId ? { ...tab, ...target } : tab));
          // The active tab moved to another chat: the Preview, Files… beside it were
          // that chat's, so they leave the window (their tabs stay in the strip).
          const left = active ? chatViewOfPath(active.path) : null;
          const arrived = chatViewOfPath(target.path);
          // The same chat on another session: its views follow it.
          if (left && !left.full && arrived && chatPathname(arrived.chatPath) === chatPathname(left.chatPath))
            return { tabs: withViewsFollowing(tabs, active?.path, target.path) };
          if (!left || left.full || !state.layout || panesOf(state.layout).length < 2) return { tabs };
          const byId = new Map(state.tabs.map((tab) => [tab.id, tab] as const));
          let layout: LayoutNode | null = state.layout;
          for (const pane of panesOf(state.layout)) {
            const view = pane.tabId === active?.id ? null : chatViewOfPath(byId.get(pane.tabId)?.path ?? "");
            if (view?.full && chatPathname(view.chatPath) === chatPathname(left.chatPath) && layout)
              layout = removePane(layout, pane.id);
          }
          return layout === state.layout ? { tabs } : withLayout(layoutOf(state), { tabs, layout });
        }),
      dropTab: (tabId, paneId, edge) =>
        set((state) => {
          const placed = placeTab(state, tabId, paneId, edge);
          if (!placed) return state;
          return withLayout(layoutOf(state), {
            ...placed,
            activationSeq: state.activationSeq + 1,
            activationMode: "push" as const,
          });
        }),
      focusPane: (paneId) =>
        set((state) => {
          const pane = findPane(state.layout, paneId);
          if (!pane || pane.tabId === state.activeTabId) return state;
          return withLayout(layoutOf(state), {
            activeTabId: pane.tabId,
            focusedPaneId: pane.id,
            activationSeq: state.activationSeq + 1,
            activationMode: "replace" as const,
          });
        }),
      switchPaneTab: (paneId, tabId) =>
        set((state) => {
          const pane = findPane(state.layout, paneId);
          if (!state.layout || !pane || !state.tabs.some((tab) => tab.id === tabId)) return state;
          if (pane.tabId === tabId) return state;
          // On screen in another pane already: that pane is where the tab is.
          const shown = paneOfTab(state.layout, tabId);
          const layout = shown ? state.layout : setPaneTab(state.layout, paneId, tabId);
          return withLayout(layoutOf(state), {
            layout,
            activeTabId: tabId,
            focusedPaneId: shown?.id ?? paneId,
            activationSeq: state.activationSeq + 1,
            activationMode: "replace" as const,
          });
        }),
      closePane: (paneId) =>
        set((state) => {
          const panes = panesOf(state.layout);
          const index = panes.findIndex((pane) => pane.id === paneId);
          if (!state.layout || index < 0 || panes.length < 2) return state;
          const layout = removePane(state.layout, paneId);
          if (paneId !== state.focusedPaneId) return withLayout(layoutOf(state), { layout });
          const remaining = panes.filter((pane) => pane.id !== paneId);
          const next = remaining[Math.min(index, remaining.length - 1)];
          return withLayout(layoutOf(state), {
            layout,
            activeTabId: next?.tabId ?? state.activeTabId,
            focusedPaneId: next?.id ?? null,
            activationSeq: state.activationSeq + 1,
            activationMode: "replace" as const,
          });
        }),
      closeViews: (ownerId) => {
        const before = get().tabs;
        set((state) => {
          const owners = viewTabOwners(state.tabs);
          const tabs = state.tabs.filter((tab) => owners.get(tab.id) !== ownerId);
          if (tabs.length === state.tabs.length) return state;
          // A view that held the window's focus hands it to its chat.
          const focusGoesToChat = state.activeTabId !== null && owners.get(state.activeTabId) === ownerId;
          return withLayout(layoutOf(state), {
            tabs,
            ...(focusGoesToChat && {
              activeTabId: ownerId,
              activationSeq: state.activationSeq + 1,
              activationMode: "replace" as const,
            }),
          });
        });
        const remaining = new Set(get().tabs.map((tab) => tab.id));
        for (const tab of before) if (!remaining.has(tab.id)) closeGuards.get(tab.kind)?.closed(tab);
      },
      movePane: (paneId, targetPaneId, edge) =>
        set((state) => {
          const moving = findPane(state.layout, paneId);
          if (!state.layout || !moving) return state;
          const layout = movePaneInLayout(state.layout, paneId, targetPaneId, edge, `split-${uuid()}`);
          if (layout === state.layout) return state;
          // The moved tab is on screen before and after, so focusing it is no new place to go Back to.
          const focusedPaneId = edge === "center" ? targetPaneId : paneId;
          const changed = state.activeTabId !== moving.tabId;
          return withLayout(layoutOf(state), {
            layout,
            activeTabId: moving.tabId,
            focusedPaneId,
            ...(changed && { activationSeq: state.activationSeq + 1, activationMode: "replace" as const }),
          });
        }),
      unsplitPane: (paneId, beforeIndex) => {
        const pane = findPane(get().layout, paneId);
        if (!pane || panesOf(get().layout).length < 2) return;
        get().closePane(paneId);
        if (beforeIndex === undefined) return;
        const { tabs, reorderTab } = get();
        const from = tabs.findIndex((tab) => tab.id === pane.tabId);
        if (from < 0) return;
        const slot = Math.max(0, Math.min(beforeIndex, tabs.length));
        reorderTab(from, slot > from ? slot - 1 : slot);
      },
      resizeSplit: (splitId, ratio) =>
        set((state) => {
          if (!state.layout) return state;
          const layout = setSplitRatio(state.layout, splitId, ratio);
          return layout === state.layout ? state : { layout };
        }),
      setShownChips: (chipIds) => set({ shownChips: chipIds }),
      setProjectFilter: (projectId) => set({ projectFilter: projectId }),
      chooseProjectFilter: (projectId, keys) => {
        const { tabs, activeTabId } = get();
        const owners = viewTabOwners(tabs);
        const ofProject = tabs.filter((tab) => !owners.has(tab.id) && keys.get(tab.id) === projectId);
        set({ projectFilter: projectId });
        const first = ofProject[0];
        if (!projectId || !first) return Boolean(first);
        const activeChip = activeTabId ? (owners.get(activeTabId) ?? activeTabId) : null;
        if (!ofProject.some((tab) => tab.id === activeChip)) get().activateTab(first.id);
        return true;
      },
      noteRouteProject: (path, projectKey) =>
        set((state) => {
          if (state.routePath === path || projectKey === undefined) return state;
          const leaves =
            state.projectFilter !== null &&
            projectKey !== NO_PROJECT_KEY &&
            projectKey !== DRAFT_KEY &&
            projectKey !== state.projectFilter;
          return { routePath: path, ...(leaves && { projectFilter: null }) };
        }),
    }),
    {
      name: STORAGE_KEYS.studioTabs,
      storage: createJSONStorage(() => localStateStorage),
      partialize: (state) => ({
        tabs: state.tabs,
        activeTabId: state.activeTabId,
        activationSeq: state.activationSeq,
        layout: state.layout,
        focusedPaneId: state.focusedPaneId,
        parkedLayouts: state.parkedLayouts,
        projectFilter: state.projectFilter,
      }),
      merge: (persisted, current) => {
        const saved = persisted as { projectFilter?: unknown } | null;
        return {
          ...current,
          ...sanitizePersisted(persisted),
          projectFilter: typeof saved?.projectFilter === "string" ? saved.projectFilter : null,
        };
      },
    },
  ),
);

registerAuthenticatedStateReset("tabs-store", () =>
  useTabsStore.setState({
    tabs: [],
    activeTabId: null,
    activationSeq: 0,
    activationMode: "push",
    layout: null,
    focusedPaneId: null,
    parkedLayouts: [],
    projectFilter: null,
    routePath: null,
    shownChips: null,
  }),
);
