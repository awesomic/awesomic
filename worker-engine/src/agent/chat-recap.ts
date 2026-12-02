/**
 * Chat recap: a tiny plain-language "Done / Next" line Studio adds under a
 * final assistant reply once a chat has grown long enough to lose track of.
 *
 * Pure rules and the fast-model call live here; chat-recap-updater.ts owns
 * the database read/write and the live side event. The recap is stored on the
 * reply's `content.recap`, rendered by the UI under that reply, and replayed
 * to the agent with the reply (`formatRecapForTranscript`).
 */

import Anthropic from "@anthropic-ai/sdk";
import { type AnthropicLike, buildHistoryForPrompt, type TitleHistoryMessage } from "@/agent/title-generator.ts";
import { recordStudioProviderSpend } from "@/monitoring/studio-provider-spend.ts";
import { loadConfigSafe } from "@/shared/config.ts";
import { serverProviderKey } from "@/shared/server-provider-keys.ts";

/** Final agent replies needed since the previous recap (or the chat start). */
export const RECAP_MIN_REPLIES = 4;
/**
 * Agent reply text needed since the previous recap, in characters (about two
 * screens of reading). Quick back-and-forth chats stay recap-free.
 */
export const RECAP_MIN_REPLY_CHARS = 3000;
/** Hard cap on the stored recap; the prompt asks for about 20 words. */
export const MAX_RECAP_CHARS = 200;
/** Named literal shared by the SSE side event and the UI listener. */
export const MESSAGE_RECAP_EVENT_TYPE = "message_recap";
/** The marker the agent sees in front of a recap in its replayed history. */
export const RECAP_TRANSCRIPT_PREFIX = "[recap]";

const MAX_OUTPUT_TOKENS = 120;

const RECAP_SYSTEM_PROMPT =
  "You write a tiny recap of a chat between a user and an AI agent, so the user knows in two seconds where things stand. " +
  "Output exactly this form: Done: <what is finished>. Next: <the next step, or what the agent needs from the user>. " +
  "Each part is at most 8 words; about 15 words in total, never more than 20. " +
  "Use words a 10-year-old knows. No jargon, no names of files or tools, no code, no markdown, no emoji. " +
  "Write in the language of the user's messages; translate the words Done and Next into that language too.";

export interface RecapProgress {
  /** Final agent replies since the previous recap, counting the newest one. */
  repliesSinceRecap: number;
  /** Characters of agent reply text in those replies. */
  charsSinceRecap: number;
}

/** Whether the chat has grown long enough since the previous recap to need a new one. */
export function shouldGenerateRecap({ repliesSinceRecap, charsSinceRecap }: RecapProgress): boolean {
  return (
    Number.isSafeInteger(repliesSinceRecap) &&
    repliesSinceRecap >= RECAP_MIN_REPLIES &&
    Number.isFinite(charsSinceRecap) &&
    charsSinceRecap >= RECAP_MIN_REPLY_CHARS
  );
}

/**
 * One line, no markdown or wrapping quotes, capped at MAX_RECAP_CHARS on a
 * word boundary. Returns null when nothing readable is left.
 */
export function cleanRecap(raw: string): string | null {
  let text = raw
    .replace(/\*+|`+|^#{1,6}\s+/gm, "")
    .replace(/^\s*(?:[※~]\s*)?recap\s*:\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
  const first = text.at(0);
  const last = text.at(-1);
  if (text.length >= 2 && first && last && `"'“«`.includes(first) && `"'”»`.includes(last)) {
    text = text.slice(1, -1).trim();
  }
  if (!text) return null;
  const chars = Array.from(text);
  if (chars.length <= MAX_RECAP_CHARS) return text;
  const cut = chars.slice(0, MAX_RECAP_CHARS).join("");
  const boundary = cut.lastIndexOf(" ");
  return `${(boundary > MAX_RECAP_CHARS / 2 ? cut.slice(0, boundary) : cut).replace(/[\s,;:–—-]+$/, "")}…`;
}

/** The stored recap, when the content carries a usable one. */
export function readRecap(content: unknown): string | null {
  if (!content || typeof content !== "object" || Array.isArray(content)) return null;
  const recap = (content as { recap?: unknown }).recap;
  if (typeof recap !== "string") return null;
  const text = recap.trim();
  return text && Array.from(text).length <= MAX_RECAP_CHARS + 1 ? text : null;
}

/** The reply text as the agent reads it in its history: the recap follows the reply. */
export function formatRecapForTranscript(replyText: string, recap: string | null): string {
  return recap ? `${replyText}\n\n${RECAP_TRANSCRIPT_PREFIX} ${recap}` : replyText;
}

/**
 * Turn-context note for a natively resumed provider session, whose own
 * transcript never saw the recap Studio added under its last reply.
 */
export function buildRecapTurnNote(recap: string | null): string {
  return recap
    ? `Studio showed the user this recap under your previous reply:\n${RECAP_TRANSCRIPT_PREFIX} ${recap}`
    : "";
}

export interface GenerateRecapOptions {
  apiKey?: string;
  client?: AnthropicLike;
}

/** Ask the fast model for a recap of the conversation; null when there is nothing to say. */
export async function generateChatRecap(
  history: TitleHistoryMessage[],
  opts: GenerateRecapOptions,
): Promise<string | null> {
  const messages = buildHistoryForPrompt(history);
  if (messages.length === 0) return null;
  const client: AnthropicLike =
    opts.client ?? new Anthropic({ apiKey: opts.apiKey ?? serverProviderKey("anthropic") ?? "" });
  const transcript = messages.map((m) => `${m.role.toUpperCase()}: ${m.text}`).join("\n\n");
  const model = loadConfigSafe().fastModel!;
  const response = await client.messages.create({
    model,
    max_tokens: MAX_OUTPUT_TOKENS,
    system: RECAP_SYSTEM_PROMPT,
    messages: [{ role: "user", content: `Conversation so far:\n\n${transcript}\n\nRecap:` }],
  });
  void recordStudioProviderSpend({ source: "chat_recap", model, usage: response.usage });
  // A recap cut off mid-sentence would lose its "Next" half; better none.
  if (response.stop_reason === "max_tokens") return null;
  const text = response.content
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
  return cleanRecap(text);
}
