import type { Row } from "../../api/chat-v1-types";
import { chatHasAgent } from "../project/messages-sections";
import type { PeopleRow } from "./people-row";
export function mergeRecents<T extends { id: string; lastActivityAt?: string | null | undefined; createdAt: string }>(
  items: readonly T[],
  rows: readonly Row[],
  search = "",
  unreadOnly = false,
  /** `false` keeps the list to `items` (the agent chats); "with-agent" adds the groups an agent works in; `true` adds every people's chat. */
  people: boolean | "with-agent" = true,
): { id: string; at: string; item: T | null; row: Row | undefined }[] {
  const indexed = new Map(rows.map((row) => [row.id, row]));
  const legacy = items.map((item) => ({
    id: item.id,
    at: item.lastActivityAt ?? item.createdAt,
    item,
    row: indexed.get(item.id),
  }));
  const extras = (people ? rows : [])
    .filter(
      (row) =>
        row.kind !== "agent" &&
        (people !== "with-agent" || chatHasAgent(row)) &&
        !items.some((item) => item.id === row.id) &&
        (!search || row.title.toLowerCase().includes(search.toLowerCase())) &&
        (!unreadOnly || (row.unread && !row.muted)),
    )
    .map((row) => ({ id: row.id, at: row.lastActivityAt, item: null, row }))
    .sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id));
  const result: { id: string; at: string; item: T | null; row: Row | undefined }[] = [];
  for (const entry of legacy) {
    while (extras[0] && extras[0].at > entry.at) {
      const next = extras.shift();
      if (next) result.push(next);
    }
    result.push(entry);
  }
  return [...result, ...extras];
}

/**
 * Threads are not rows of their own in the sidebar: an agent works in a thread under its group, and the
 * group's row speaks for it. Each followed thread's unread messages, newer activity and latest line move
 * onto its group (the row then opens on the newest unread thread); the thread rows themselves drop out.
 * A thread whose group the reader cannot see in the list stays out too.
 */
export function foldThreadsIntoGroups(rows: readonly Row[]): PeopleRow[] {
  const threadsByGroup = new Map<string, Row[]>();
  for (const row of rows) {
    if (row.kind !== "thread" || !row.parent) continue;
    const list = threadsByGroup.get(row.parent.id) ?? [];
    list.push(row);
    threadsByGroup.set(row.parent.id, list);
  }
  return rows
    .filter((row) => row.kind !== "thread")
    .map((row) => {
      const threads = threadsByGroup.get(row.id);
      if (row.kind !== "group_chat" || !threads?.length) return row;
      const unread = threads
        .filter((thread) => thread.unread && !thread.muted)
        .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt) || a.id.localeCompare(b.id));
      const newest = [row, ...threads].reduce((a, b) => (b.lastActivityAt > a.lastActivityAt ? b : a));
      const countThreads = !row.muted;
      return {
        ...row,
        unread: row.unread || (countThreads && unread.length > 0),
        unreadCount: row.unreadCount + (countThreads ? unread.reduce((sum, thread) => sum + thread.unreadCount, 0) : 0),
        lastActivityAt: newest.lastActivityAt,
        preview: newest.preview,
        // The group's own activity stays known whenever threads were folded in: its receipt cannot be newer than that.
        folded: {
          ownLastActivityAt: row.lastActivityAt,
          unreadThreads: countThreads
            ? unread.map((thread) => ({ id: thread.id, lastActivityAt: thread.lastActivityAt }))
            : [],
        },
        ...(countThreads && unread[0] ? { unreadThreadId: unread[0].id } : {}),
      };
    });
}

/**
 * Whether Chats' Recents lists any people chat once search and unread-only are applied. `hiddenIds` are the
 * chats the Needs you block above the list already draws. The page's empty states follow this, so they never
 * say "nothing here" over rows the list shows, nor draw an empty list.
 */
export function peopleChatsListed(
  rows: readonly Row[],
  {
    show,
    search,
    unreadOnly,
    hiddenIds,
  }: { show: boolean; search: string; unreadOnly: boolean; hiddenIds: ReadonlySet<string> },
): boolean {
  if (!show) return false;
  return mergeRecents<{ id: string; createdAt: string }>([], rows, search, unreadOnly, true).some(
    (entry) => !hiddenIds.has(entry.id),
  );
}
