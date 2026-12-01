export type PrimaryRoute = { kind: "chat" | "redirect"; chatId: string } | { kind: "legacy" | "unavailable" };
export function resolvePrimaryRoute(
  taskId: string,
  chats: readonly { chatId: string; kind: string; role: string; unlinkedAt: string | null }[],
): PrimaryRoute {
  const primary = chats.find((chat) => chat.role === "primary" && !chat.unlinkedAt);
  if (!primary) return { kind: "unavailable" };
  if (primary.kind === "group_chat" || primary.kind === "dm" || primary.kind === "thread")
    return { kind: "chat", chatId: primary.chatId };
  return primary.chatId === taskId ? { kind: "legacy" } : { kind: "redirect", chatId: primary.chatId };
}

/** Only a missing work item permits the old task route to resolve independently. */
export function primaryLookupFailure(status: number | undefined): PrimaryRoute {
  return { kind: status === 404 ? "legacy" : "unavailable" };
}
