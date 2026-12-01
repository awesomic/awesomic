import type { Msg } from "../../../api/chat-v1-types";
export interface OriginMessage {
  origin: "agent" | "chat";
  message: Msg;
}
export function messageKey(row: OriginMessage): string {
  return `${row.origin}:${row.message.id}`;
}
export function orderMessages<T extends OriginMessage>(rows: readonly T[]): T[] {
  return [...rows].sort(
    (a, b) =>
      a.message.createdAt.localeCompare(b.message.createdAt) ||
      a.origin.localeCompare(b.origin) ||
      a.message.id.localeCompare(b.message.id),
  );
}
export function messageActions(
  message: Msg,
  viewerId: string | null,
  groupOwner: boolean,
): { edit: boolean; delete: boolean; reply: boolean; pin: boolean } {
  const person = message.source === "person" && message.author?.kind === "person" && !message.deleted;
  const own = person && viewerId !== null && message.author?.kind === "person" && message.author.id === viewerId;
  // Only people's messages can be quoted or pinned: agent output and system lines are not chat messages on the server.
  return { edit: own, delete: person && (own || groupOwner), reply: person, pin: person };
}

/** Messages from one person sent this close together read as one block under one author row. */
const FEED_GROUP_WINDOW_MS = 5 * 60_000;

/**
 * For each ordered message, whether it continues the block above it: the same person, the same
 * day, within `FEED_GROUP_WINDOW_MS` of the previous message, with no day divider between. Agent
 * and system rows, and replies (their quote needs the name above it), always start their own block.
 */
export function feedContinuations(rows: readonly OriginMessage[], dayLabels: readonly (string | null)[]): boolean[] {
  return rows.map((row, index) => {
    const previous = rows[index - 1]?.message;
    const current = row.message;
    if (!previous || dayLabels[index]) return false;
    if (current.source !== "person" || previous.source !== "person" || current.replyTo) return false;
    if (current.author?.kind !== "person" || previous.author?.kind !== "person") return false;
    if (current.author.id !== previous.author.id) return false;
    const gap = Date.parse(current.createdAt) - Date.parse(previous.createdAt);
    return Number.isFinite(gap) && gap >= 0 && gap <= FEED_GROUP_WINDOW_MS;
  });
}
