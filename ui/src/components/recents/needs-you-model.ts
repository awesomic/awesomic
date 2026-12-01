import type { AgentProvider } from "@/api/agent-session";
import type { InboxRow } from "@/api/chat-v1-types";
export function needsYouHref(row: InboxRow): string {
  const base =
    row.chat.kind === "agent"
      ? `/tasks/${row.chat.id}`
      : row.chat.kind === "thread" && row.chat.parentId
        ? `/chats/${row.chat.parentId}?thread=${encodeURIComponent(row.chat.id)}`
        : `/chats/${row.chat.id}`;
  const target = row.type === "question" ? "question" : row.type === "mention" ? "message" : null;
  return target ? `${base}${base.includes("?") ? "&" : "?"}${target}=${encodeURIComponent(row.targetId)}` : base;
}
const AGENT_NAMES: Readonly<Record<string, string>> = {
  claude: "Claude",
  codex: "Codex",
  cursor: "Cursor",
  opencode: "OpenCode",
};

/** Who the row is about, in words: "Claude", "Daria Designer". */
function actorName(row: InboxRow): string {
  if (row.actor.kind === "person") return row.actor.name;
  return AGENT_NAMES[row.actor.provider.toLowerCase()] ?? "Agent";
}

/** The agent behind the row, when it is one Studio draws a logo for. */
export function needsYouProvider(row: InboxRow): AgentProvider | null {
  if (row.actor.kind !== "agent") return null;
  const provider = row.actor.provider.toLowerCase();
  return provider in AGENT_NAMES ? (provider as AgentProvider) : null;
}

/** The headline, as the chat is named in Recents: the DM's person, a thread under its parent, else the title. */
export function needsYouTitle(row: InboxRow): string {
  if (row.chat.kind === "dm" && row.actor.kind === "person") return row.actor.name;
  if (row.chat.kind === "thread" && row.chat.parentTitle) return `${row.chat.title} ↳ #${row.chat.parentTitle}`;
  return row.chat.title;
}

/**
 * The second line, where a Recents row shows its last message: why the chat needs you, then
 * what was said. A detail that is empty or only repeats the chat or person name is left out,
 * so the line never ends in a dangling "·" or says the title twice.
 */
export function needsYouLine(row: InboxRow): string {
  const actor = actorName(row);
  const sub = row.sub?.trim() ?? "";
  const detail = !sub || sub === row.chat.title.trim() || sub === actor ? "" : sub;
  const join = (reason: string) => (detail ? `${reason} · ${detail}` : reason);
  switch (row.type) {
    case "question":
      return join(`${actor} needs you · ${row.count} ${row.count === 1 ? "question" : "questions"}`);
    case "mention":
      return join(`${actor} mentioned you${row.count > 1 ? ` · ${row.count} mentions` : ""}`);
    case "assigned":
      return join(`${actor} assigned you a task`);
    case "dm":
      return detail || (row.count > 1 ? `${row.count} new messages` : "New message");
    case "unread":
      return row.actor.kind === "person" && row.chat.kind !== "dm" && detail ? `${actor}: ${detail}` : detail;
  }
}

/** Opening these reads them; a question or mention stays until it is answered or read in place. */
export function needsYouReadsOnOpen(row: InboxRow): boolean {
  return row.type === "assigned" || row.type === "unread";
}

/**
 * The inbox rows one sidebar zone shows. Tasks keep the agent chats; Messages keep every people's chat and
 * the threads under a group.
 */
export function needsYouRowsFor(rows: readonly InboxRow[], zone: "tasks" | "messages"): InboxRow[] {
  return rows.filter((row) => (row.chat.kind === "agent") === (zone === "tasks"));
}
