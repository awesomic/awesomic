import { createContext, useContext } from "react";

/**
 * Opens a link to one of this chat's views (a transcript card's "Open canvas")
 * beside the chat, returning true when it did. False when the link is no view
 * of this chat or the chat splits itself; the link then navigates as usual.
 */
export type ChatViewLinkOpener = (href: string) => boolean;

export const ChatViewLinkContext = createContext<ChatViewLinkOpener | null>(null);

/** The opener of the chat page around a transcript card, or null outside one. */
export function useChatViewLinkOpener(): ChatViewLinkOpener | null {
  return useContext(ChatViewLinkContext);
}
