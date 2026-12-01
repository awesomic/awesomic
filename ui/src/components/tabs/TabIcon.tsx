import {
  CompassIcon,
  FileTextIcon,
  GlobeIcon,
  LinkIcon,
  MessageSquareIcon,
  MonitorIcon,
  PuzzleIcon,
} from "lucide-react";
import { readAgentToolsAppsPath } from "@/lib/agent-tools-routes";
import type { TabDescriptor } from "../../stores/tabs-store";
import { BrowserTabIcon } from "../browser/BrowserTabIcon";
import { ChatRowLeadingMark, ChatStateMarker } from "../project/chat-status-marker";
import { cn } from "../ui/cn";
import type { TabChatState } from "./use-tab-chat";

const KIND_ICONS = {
  chat: MessageSquareIcon,
  file: FileTextIcon,
  preview: MonitorIcon,
  link: LinkIcon,
  browser: GlobeIcon,
} as const;

/** Whether a chat tab leads with its chat's own mark (a face or the agent's logo) rather than its kind icon. */
function leadsWithChatMark(tab: TabDescriptor, chat: TabChatState): boolean {
  return tab.kind === "chat" && Boolean(chat.task) && Boolean(chat.person || chat.task?.provider);
}

/**
 * A tab's leading mark. A chat tab leads exactly as its Recents row does: the
 * other person's face on a task a person assigned, else the agent's logo. The
 * logo never turns into a spinner; what the agent is doing reads in the
 * trailing `TabStateMarker`. Anything else shows what kind of view it is.
 */
export function TabIcon({ tab, chat, className }: { tab: TabDescriptor; chat: TabChatState; className?: string }) {
  if (leadsWithChatMark(tab, chat) && chat.task)
    return (
      // The slot is the logo's square; a face keeps the rail's 20px and overhangs it
      // into the chip's padding, exactly as it sits beside logos in Recents.
      <span className={cn("flex size-4 shrink-0 items-center justify-center", className)}>
        <ChatRowLeadingMark
          person={chat.person}
          provider={chat.task.provider}
          running={chat.running}
          unread={chat.unread}
        />
      </span>
    );
  if (tab.kind === "browser") return <BrowserTabIcon path={tab.path} className={className} />;
  // A project's Apps list carries the puzzle the launcher and the project page show for it.
  const Icon = readAgentToolsAppsPath(tab.path)
    ? PuzzleIcon
    : /^\/explore(\/|\?|$)/.test(tab.path)
      ? CompassIcon
      : KIND_ICONS[tab.kind];
  return <Icon aria-hidden className={cn("size-3.5 shrink-0", className)} />;
}

/**
 * A tab's trailing state slot, as on the chat's Recents row: the spinner while
 * the agent works, else the unread dot, else nothing. The agent's name rides on
 * the leading logo when the tab shows one, so the slot names only what the
 * logo does not (the same split `resolveChatMarkerLabels` makes on the row).
 */
export function TabStateMarker({
  tab,
  chat,
  unread,
  className = "size-4",
}: {
  tab: TabDescriptor;
  chat: TabChatState;
  /** The chip's read state: a chat on screen in any pane is being read. */
  unread: boolean;
  className?: string;
}) {
  const provider = leadsWithChatMark(tab, chat) && !chat.person ? chat.task?.provider : null;
  return <ChatStateMarker provider={provider} running={chat.running} unread={unread} className={className} />;
}
