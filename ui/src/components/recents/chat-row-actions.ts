import { toast } from "sonner";
import { chatNotificationsApi } from "@/api/chat-notifications";
import type { Row } from "@/api/chat-v1-types";
import type { PeopleRow } from "@/components/chats/people-row";
import { type KeepSectionState, keepSectionState } from "@/components/nav/keep-section";
import { useInboxReadStore } from "@/stores/inbox-read-store";
export async function muteChatWithUndo(chatId: string, refresh: () => void) {
  try {
    const previous = await chatNotificationsApi.get(chatId);
    await chatNotificationsApi.set(chatId, "off");
    window.dispatchEvent(new Event("studio:chat-notifications-changed"));
    refresh();
    toast.success("Chat muted", {
      action: {
        label: "Undo",
        onClick: () => {
          void chatNotificationsApi
            .set(chatId, previous.level)
            .then(() => {
              window.dispatchEvent(new Event("studio:chat-notifications-changed"));
              refresh();
            })
            .catch(() => toast.error("Couldn't restore notifications."));
        },
      },
    });
  } catch {
    toast.error("Couldn't mute this chat.");
  }
}

/** Where a people row opens: a followed thread opens beside its group. */
export function peopleRowHref(row: PeopleRow): string {
  if (row.kind === "agent") return `/tasks/${row.id}`;
  if (row.kind === "thread" && row.parent) return `/chats/${row.parent.id}?thread=${row.id}`;
  // A group with an agent thread that has something unread opens on that thread.
  return row.unreadThreadId ? `/chats/${row.id}?thread=${row.unreadThreadId}` : `/chats/${row.id}`;
}

/** Navigation options for a people row: an agent chat opens as a task page, and the reader keeps the Chats panel. */
export function peopleRowNavigateOptions(row: Row): { state: KeepSectionState } | undefined {
  return row.kind === "agent" ? { state: keepSectionState("messages") } : undefined;
}

/**
 * Marks a people row read, wherever its action sits. A group that speaks for followed agent threads reads the
 * group at its own activity and every folded unread thread at its own, as ONE batch request (a request per chat
 * would spend the per-user receipt budget in a single tap). Settles when the receipts are saved.
 */
export function markPeopleRowRead(row: PeopleRow): Promise<void> {
  const store = useInboxReadStore.getState();
  const own = row.folded?.ownLastActivityAt ?? row.lastActivityAt;
  const threads = row.folded?.unreadThreads ?? [];
  if (threads.length === 0) return store.markReadEverywhere(row.id, own);
  // Forced: the row says these are unread on the server, whatever this device remembers.
  return store.markAllRead(
    [
      { id: row.id, activityAt: own },
      ...threads.map((thread) => ({ id: thread.id, activityAt: thread.lastActivityAt })),
    ],
    { force: true },
  );
}
