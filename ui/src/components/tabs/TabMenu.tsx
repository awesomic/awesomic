import {
  ArrowDownToLineIcon,
  ArrowLeftToLineIcon,
  ArrowRightToLineIcon,
  ArrowUpToLineIcon,
  CopyIcon,
  MailOpenIcon,
  PanelRightCloseIcon,
  XIcon,
} from "lucide-react";
import { toast } from "sonner";
import { viewTabOwners } from "../../lib/chat-view-tabs";
import { closeChatPane, closeChatTab, closeOtherChatTabs } from "../../stores/close-chat-tabs";
import { useInboxReadStore } from "../../stores/inbox-read-store";
import { type DropEdge, paneOfTab, panesOf } from "../../stores/tabs-layout";
import { canDropTab, type TabDescriptor, useTabsStore } from "../../stores/tabs-store";
import { ContextMenuContent, ContextMenuItem, ContextMenuSeparator } from "../ui";
import { useSinglePane } from "./use-single-pane";
import type { TabChatState } from "./use-tab-chat";

const SPLITS: ReadonlyArray<{ edge: Exclude<DropEdge, "center">; label: string; Icon: typeof ArrowLeftToLineIcon }> = [
  { edge: "right", label: "Split right", Icon: ArrowRightToLineIcon },
  { edge: "left", label: "Split left", Icon: ArrowLeftToLineIcon },
  { edge: "bottom", label: "Split down", Icon: ArrowDownToLineIcon },
  { edge: "top", label: "Split up", Icon: ArrowUpToLineIcon },
];

/**
 * Everything a tab can do, on right-click: place it beside the focused pane,
 * flip its chat's read state (as the chat's Recents row does), copy its link,
 * close it.
 * Radix mounts the items only while the menu is open, so a closed menu costs
 * the strip nothing.
 */
export function TabMenuContent({ tab, chat }: { tab: TabDescriptor; chat: TabChatState }) {
  return (
    <ContextMenuContent className="w-56">
      <TabMenuItems tab={tab} chat={chat} />
    </ContextMenuContent>
  );
}

function TabMenuItems({ tab, chat }: { tab: TabDescriptor; chat: TabChatState }) {
  // The strip's chips: a chat's views ride on its chip, so they do not count among the tabs one can close.
  const chipCount = useTabsStore((state) => {
    const owners = viewTabOwners(state.tabs);
    return state.tabs.filter((item) => !owners.has(item.id)).length;
  });
  const shownCount = useTabsStore((state) => state.shownChips?.length ?? chipCount);
  const layout = useTabsStore((state) => state.layout);
  const focusedPaneId = useTabsStore((state) => state.focusedPaneId);
  const { dropTab } = useTabsStore.getState();
  const markRead = useInboxReadStore((state) => state.markReadEverywhere);
  const markUnread = useInboxReadStore((state) => state.markUnread);
  const pane = paneOfTab(layout, tab.id);
  const paneCount = panesOf(layout).length;
  const task = chat.task;
  // An upright iPad shows one pane at a time, so it offers no split it could not show.
  const singlePane = useSinglePane();
  const closablePane = pane !== null && paneCount > 1;
  return (
    <>
      {!singlePane &&
        SPLITS.map(({ edge, label, Icon }) => (
          <ContextMenuItem
            key={edge}
            disabled={!focusedPaneId || !canDropTab(useTabsStore.getState(), tab.id, focusedPaneId, edge)}
            onSelect={() => focusedPaneId && dropTab(tab.id, focusedPaneId, edge)}
          >
            <Icon />
            {label}
          </ContextMenuItem>
        ))}
      {closablePane && (
        <ContextMenuItem onSelect={() => void closeChatPane(pane.id)}>
          <PanelRightCloseIcon />
          Close pane
        </ContextMenuItem>
      )}
      {task && (!singlePane || closablePane) && <ContextMenuSeparator />}
      {task && (
        <ContextMenuItem
          onSelect={() =>
            chat.unread ? markRead(task.id, task.lastActivityAt ?? task.createdAt) : markUnread(task.id)
          }
        >
          <MailOpenIcon />
          {chat.unread ? "Mark as read" : "Mark as unread"}
        </ContextMenuItem>
      )}
      <ContextMenuItem
        onSelect={() => {
          const url = tab.kind === "link" ? new URLSearchParams(tab.path.split("?")[1] ?? "").get("url") : null;
          void navigator.clipboard
            .writeText(url ?? `${window.location.origin}${tab.path}`)
            .then(() => toast.success("Link copied"))
            .catch(() => toast.error("Couldn't copy the link"));
        }}
      >
        <CopyIcon />
        Copy link
      </ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem disabled={chipCount < 2} onSelect={() => void closeChatTab(tab.id)}>
        <XIcon />
        Close tab
      </ContextMenuItem>
      <ContextMenuItem disabled={shownCount < 2} onSelect={() => void closeOtherChatTabs(tab.id)}>
        Close other tabs
      </ContextMenuItem>
    </>
  );
}
