import type { Row } from "@/api/chat-v1-types";
import { STORAGE_KEYS } from "@/lib/storage-keys";

/** Rows the Messages rail lists before "Show more". */
export const MESSAGES_RAIL_LIMIT = 8;

/** Rows the Recents section lists. It is a quick jump, never a second copy of the whole list. */
export const MESSAGES_RECENTS_LIMIT = 5;

export type MessageSections = { all: Row[]; recents: Row[]; direct: Row[]; agents: Row[]; groups: Row[] };

const byActivity = (a: Row, b: Row) => b.lastActivityAt.localeCompare(a.lastActivityAt) || a.id.localeCompare(b.id);
const isUnread = (row: Row) => row.unread && !row.muted;
const rowTitle = (row: Row) => (row.kind === "dm" ? row.peer?.name || row.title : row.title);

/** A chat an agent takes part in: a chat with an agent, or a group an agent was called into. */
export const chatHasAgent = (row: Row): boolean =>
  (row.kind === "agent" && Boolean(row.provider)) || (row.kind === "group_chat" && (row.agents?.length ?? 0) > 0);

/** What the Chats lists hold: people's chats and chats with an agent. A task nobody has run an agent on is a task, not a chat. */
const isChatListed = (row: Row): boolean => row.kind !== "thread" && (row.kind !== "agent" || Boolean(row.provider));

/**
 * Splits the chats into the rail's sections, newest activity first (`all` is every chat, for the page): Recents (every kind, the newest few),
 * then Agents (chats with an agent, groups with one included), Direct messages and Groups. A chat shows in
 * every section it belongs to; Recents holds the newest few of them, so it lists a pinned chat too.
 * Threads stay out: until they have a life of their own they are only what an agent does inside a group,
 * and the group's row carries that. So does a task with no agent on it. A search matches the title (a DM's person).
 */
export function buildMessageSections(rows: readonly Row[], { query = "" }: { query?: string } = {}): MessageSections {
  const needle = query.trim().toLowerCase();
  const kept = rows
    .filter((row) => isChatListed(row) && (!needle || rowTitle(row).toLowerCase().includes(needle)))
    .sort(byActivity);
  return {
    all: kept,
    recents: kept.slice(0, MESSAGES_RECENTS_LIMIT),
    direct: kept.filter((row) => row.kind === "dm"),
    agents: kept.filter(chatHasAgent),
    groups: kept.filter((row) => row.kind === "group_chat"),
  };
}

/**
 * The rows a section shows. Collapsed to `limit` newest, but an unread row and the open chat always stay
 * visible: "Show more" must never hide what is new. `hidden` is how many rows "Show more" would reveal.
 */
export function visibleSectionRows(
  rows: readonly Row[],
  {
    limit = MESSAGES_RAIL_LIMIT,
    expanded = false,
    activeId = null,
  }: { limit?: number; expanded?: boolean; activeId?: string | null } = {},
): { rows: Row[]; hidden: number } {
  if (expanded) return { rows: [...rows], hidden: 0 };
  const shown = rows.filter((row, index) => index < limit || isUnread(row) || row.id === activeId);
  return { rows: shown, hidden: rows.length - shown.length };
}

/** Messages new to the reader across a section's unmuted chats; the number beside its heading. */
export const sectionUnreadMessages = (rows: readonly Row[]): number =>
  rows.reduce((sum, row) => sum + (isUnread(row) ? row.unreadCount : 0), 0);

/** Unread chats first, then the rest, each part in the order given (newest activity first). A muted chat is not "unread" here. */
export function unreadFirst(rows: readonly Row[]): Row[] {
  return [...rows.filter(isUnread), ...rows.filter((row) => !isUnread(row))];
}

export type MessagesSectionKey = "recents" | "direct" | "agents" | "groups";

/** With nothing stored, Recents opens and the longer lists start folded. */
const OPEN_BY_DEFAULT: ReadonlySet<MessagesSectionKey> = new Set(["recents"]);

export function readCollapsed(key: MessagesSectionKey): boolean {
  const fallback = !OPEN_BY_DEFAULT.has(key);
  try {
    const stored = localStorage.getItem(`${STORAGE_KEYS.messagesSectionCollapsed}.${key}`);
    return stored === null ? fallback : stored === "true";
  } catch {
    return fallback;
  }
}

export function persistCollapsed(key: MessagesSectionKey, collapsed: boolean): void {
  try {
    localStorage.setItem(`${STORAGE_KEYS.messagesSectionCollapsed}.${key}`, String(collapsed));
  } catch {
    // A refused write only loses the remembered fold.
  }
}
