/**
 * Project and teammate mentions in chat message text.
 *
 * The composer stores a mention verbatim in the user message as a markdown-style
 * link: `[@Dev Website](/projects/<uuid>)` or `[@Ann](/u/<uuid>)`. There is no
 * separate payload field, so the server reads mentions from the text alone.
 */

/**
 * Canonical mention token. Keep byte-identical with the twin in
 * `ui/src/lib/chat-mentions.ts` — separate Bun/Vite packages cannot share a
 * module. A focused test on each side pins the source string.
 */
export const CHAT_MENTION_RE =
  // biome-ignore lint/complexity/noUselessEscapeInRegex: the source must stay byte-identical to the contract and its UI twin.
  /\[@([^\[\]\n]{1,120})\]\(\/(projects|u)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\)/gi;

/** One message notifies at most this many people; later tokens are ignored. */
export const MAX_CHAT_PERSON_MENTIONS = 20;

export interface ChatPersonMention {
  /** Lowercased user UUID. */
  userId: string;
  name: string;
}

/** Teammates tagged in a message, first occurrence wins, capped at `MAX_CHAT_PERSON_MENTIONS`. */
export function parseChatPersonMentions(text: string): ChatPersonMention[] {
  const mentions: ChatPersonMention[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(CHAT_MENTION_RE)) {
    if ((match[2] ?? "").toLowerCase() !== "u") continue;
    const userId = (match[3] ?? "").toLowerCase();
    if (seen.has(userId)) continue;
    seen.add(userId);
    mentions.push({ userId, name: match[1] ?? "" });
    if (mentions.length >= MAX_CHAT_PERSON_MENTIONS) break;
  }
  return mentions;
}

/** Message text for titles, previews, and notifications: each token becomes `@name`. */
export function chatMentionsToPlainText(text: string): string {
  return text.replace(CHAT_MENTION_RE, (_raw, name: string) => `@${name}`);
}
