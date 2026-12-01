import { viewTabOwners } from "../lib/chat-view-tabs";
import { canCloseViewTab } from "./chat-views-store";
import { findPane } from "./tabs-layout";
import { useTabsStore } from "./tabs-store";

/**
 * Closing a chat's tab, its split, or one of its views from outside the view's own page: every view that goes
 * is asked first (Video Studio may refuse, and says why itself), and nothing closes if one refuses. The tabs
 * store itself only closes; a person's close goes through here.
 *
 * `ids` are the tabs that close. Each is asked itself (a Video Studio opened fullscreen is a tab of its own and
 * holds its own check; a chat has none), and so is each view it owns, unless the chat stays (`keepOwners`).
 */
async function mayClose(ids: ReadonlySet<string>, keepOwners = false): Promise<boolean> {
  if (!keepOwners) {
    for (const id of ids) if (!(await canCloseViewTab(id))) return false;
  }
  for (const [viewId, ownerId] of viewTabOwners(useTabsStore.getState().tabs)) {
    if (ids.has(ownerId) && !(await canCloseViewTab(viewId))) return false;
  }
  return true;
}

/** Closes a chat's tab with its views. */
export async function closeChatTab(id: string): Promise<void> {
  if (await mayClose(new Set([id]))) useTabsStore.getState().closeTab(id);
}

/** Closes every tab shown in the strip but this one, and the views of the chats among them. */
export async function closeOtherChatTabs(id: string): Promise<void> {
  const { tabs, shownChips } = useTabsStore.getState();
  const owners = viewTabOwners(tabs);
  const closing = new Set(
    tabs
      .filter((tab) => tab.id !== id && !owners.has(tab.id) && (!shownChips || shownChips.includes(tab.id)))
      .map((tab) => tab.id),
  );
  const viewsOfClosing = () =>
    [...viewTabOwners(useTabsStore.getState().tabs)].flatMap(([viewId, ownerId]) =>
      closing.has(ownerId) ? [viewId] : [],
    );
  const asked = new Set(viewsOfClosing());
  if (!(await mayClose(closing))) return;
  for (let fresh = viewsOfClosing().filter((viewId) => !asked.has(viewId)); fresh.length > 0; ) {
    for (const viewId of fresh) {
      asked.add(viewId);
      if (!(await canCloseViewTab(viewId))) return;
    }
    fresh = viewsOfClosing().filter((viewId) => !asked.has(viewId));
  }
  useTabsStore.getState().closeOtherTabs(id, closing);
}

/** Closes one view of a chat; the chat and its other views stay. */
export async function closeViewTab(id: string): Promise<void> {
  if (await canCloseViewTab(id)) useTabsStore.getState().closeTab(id);
}

/** Closes a chat's split with all its views; the chat stays. */
export async function closeChatViews(ownerId: string): Promise<void> {
  if (await mayClose(new Set([ownerId]), true)) useTabsStore.getState().closeViews(ownerId);
}

/**
 * Closes a pane: the pane of a chat's view closes the chat's split with its views (asked first); any other pane
 * leaves the window and its tab stays in the strip.
 */
export async function closeChatPane(paneId: string): Promise<void> {
  const { layout, tabs, closePane } = useTabsStore.getState();
  const tabId = findPane(layout, paneId)?.tabId;
  const ownerId = tabId ? viewTabOwners(tabs).get(tabId) : undefined;
  if (ownerId) await closeChatViews(ownerId);
  else closePane(paneId);
}
