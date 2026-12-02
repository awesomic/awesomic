/**
 * Haiku-backed chat title generator for the v2 agent loop.
 *
 * Two modes, both chosen by title-updater.ts:
 *   - fresh: name the chat from the conversation so far;
 *   - recheck: given the current title, answer KEEP unless the topic moved on.
 *
 * Titles are short sidebar/header labels (they must fit a phone header):
 * 2-5 plain words, at most MAX_TITLE_CHARS (about one line of the mobile chat
 * list). The prompt asks for that; a reply over the limit gets one "shorten
 * this" follow-up call, and only if that is still too long does sanitizeTitle
 * cut it at a word boundary — a verbose reply cannot break the layout, and the
 * cut stays the rare last resort.
 */

import Anthropic from "@anthropic-ai/sdk";
import { recordStudioProviderSpend } from "@/monitoring/studio-provider-spend.ts";
import { loadConfigSafe } from "@/shared/config.ts";
import { serverProviderKey } from "@/shared/server-provider-keys.ts";

const MAX_OUTPUT_TOKENS = 48;
export const MAX_TITLE_CHARS = 32;
export const MAX_TITLE_WORDS = 5;
/** Cap how much of the chat we hand Haiku — protects against runaway prompt cost. */
const MAX_HISTORY_MESSAGES = 30;
const MAX_TOTAL_CHARS = 12_000;
const PER_MESSAGE_CHAR_CAP = 2_000;
const KEEP_REPLY = "KEEP";
/**
 * A recheck reply that keeps the title: exactly KEEP, KEEP plus a separated
 * explanation ("KEEP — same topic", "KEEP: …", "KEEP (…)"), or "keep the current
 * title". Not "Keep-alive settings" or "Keep app landing" — those are new titles.
 */
const KEEP_PATTERN = /^keep(?:$|\s*[—–:.,;(]|\s+-\s|\s+(?:the\s+)?(?:current\s+|existing\s+)?title\b)/i;

export interface TitleHistoryMessage {
  role: "user" | "assistant";
  text: string;
}

export interface AnthropicLike {
  messages: {
    create: (args: Anthropic.MessageCreateParamsNonStreaming) => Promise<Anthropic.Message>;
  };
}

export interface GenerateTitleOptions {
  apiKey?: string;
  client?: AnthropicLike;
  /**
   * Recheck mode: the title the chat has now. The model answers KEEP unless
   * this title is clearly wrong for the conversation; a KEEP (or the same
   * title back) resolves to null.
   */
  currentTitle?: string;
}

const TITLE_RULES =
  `Title rules: 2-5 plain words, at most ${MAX_TITLE_CHARS} characters. ` +
  "Name the topic the user is working on, not the assistant's reply. " +
  "Write in the language of the user's messages. Sentence case: capitalize only the first word and proper names. " +
  "No quotes, emoji, prefixes, or trailing punctuation. " +
  "Good: Лендінг для кав'ярні · Pitch deck for investors · Logo ideas.";

const FRESH_SYSTEM_PROMPT = `You name a chat. Output ONLY the title. ${TITLE_RULES}`;

const RECHECK_SYSTEM_PROMPT =
  `You keep a chat title up to date, and you change it rarely. Reply with exactly ${KEEP_REPLY} ` +
  "unless the current title is clearly wrong for what the conversation is about now, because the user moved to a different topic. " +
  `Follow-ups, refinements, revisions, and next steps of the same work are not a new topic: reply ${KEEP_REPLY}. ` +
  `Only when the topic really changed, output ONLY the new title. ${TITLE_RULES}`;

const SHORTEN_SYSTEM_PROMPT =
  "You shorten a chat title that is too long. Keep its meaning and language; drop details, not the topic. " +
  `Output ONLY the shorter title. ${TITLE_RULES}`;

export async function generateTaskTitleFromHistory(
  history: TitleHistoryMessage[],
  opts: GenerateTitleOptions,
): Promise<string | null> {
  const messages = buildHistoryForPrompt(history);
  if (messages.length === 0) return null;

  const client: AnthropicLike =
    opts.client ?? new Anthropic({ apiKey: opts.apiKey ?? serverProviderKey("anthropic") ?? "" });

  const transcript = messages.map((m) => `${m.role.toUpperCase()}: ${m.text}`).join("\n\n");
  const currentTitle = opts.currentTitle?.trim();

  let title = cleanTitle(
    await askTitleModel(
      client,
      currentTitle ? RECHECK_SYSTEM_PROMPT : FRESH_SYSTEM_PROMPT,
      currentTitle
        ? `Current title: ${currentTitle}\n\nConversation so far:\n\n${transcript}\n\n${KEEP_REPLY} or new title:`
        : `Conversation so far:\n\n${transcript}\n\nTitle:`,
    ),
  );
  // A recheck may answer "KEEP — same topic": any reply that opens with KEEP keeps the title.
  if (!title || (currentTitle && KEEP_PATTERN.test(title))) return null;

  if (!fitsTitleLimits(title)) {
    // One retry with the long title as context: the model shortens by meaning,
    // where a mechanical cut gives "Why Month-End Close Still Takes". If the
    // retry fails or is no shorter, the word-boundary cut below still applies.
    const shorter = await askTitleModel(client, SHORTEN_SYSTEM_PROMPT, `Too long: ${title}\n\nShorter title:`)
      .then(cleanTitle)
      .catch(() => null);
    if (shorter && !KEEP_PATTERN.test(shorter) && codePoints(shorter) < codePoints(title)) title = shorter;
  }

  const fitted = sanitizeTitle(title);
  if (!fitted) return null;
  if (currentTitle && fitted.toLocaleLowerCase() === currentTitle.toLocaleLowerCase()) return null;
  return fitted;
}

async function askTitleModel(client: AnthropicLike, system: string, content: string): Promise<string> {
  const model = loadConfigSafe().fastModel!;
  const response = await client.messages.create({
    model,
    max_tokens: MAX_OUTPUT_TOKENS,
    system,
    messages: [{ role: "user", content }],
  });
  void recordStudioProviderSpend({ source: "chat_title", model, usage: response.usage });
  return response.content
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("")
    .trim();
}

/** Opening quote → the closing quotes that pair with it (ascii, smart, low-9, guillemets either way). */
const QUOTE_PAIRS: Record<string, string> = {
  '"': '"',
  "'": "'",
  "`": "`",
  "«": "»",
  "»": "«",
  "“": "”",
  "”": "”",
  "„": "“”",
  "‘": "’",
  "‚": "‘’",
};
const EMOJI = /\p{Extended_Pictographic}|[\u{1F1E6}-\u{1F1FF}]|\u{FE0F}|\u{200D}|\u{20E3}/gu;
/** Punctuation that reads as noise at the end of a label, including a dangling dash or colon left by a cut. */
const TRAILING_PUNCTUATION = /[\s.,;:!?…\-–—/|&(]+$/;
/** English and Ukrainian articles, prepositions, conjunctions — a cut title must not end on one. */
const DANGLING_CONNECTORS = new Set(
  (
    "a an the and or of for to in on at by with from about into vs " +
    "і й та а або чи для з із зі в у на до по від про за при через під над як"
  ).split(" "),
);

/**
 * Deterministic guard on any title before it is stored: cleanTitle, then — only
 * if it still breaks MAX_TITLE_WORDS / MAX_TITLE_CHARS — a cut at the last
 * whole word that fits, cleaned again. Idempotent: sanitizeTitle(sanitizeTitle(x))
 * === sanitizeTitle(x), so title-updater.ts sees a stored title as settled.
 */
export function sanitizeTitle(raw: string): string | null {
  const clean = cleanTitle(raw);
  if (!clean) return null;
  if (fitsTitleLimits(clean)) return clean;
  const words = clean.split(" ").slice(0, MAX_TITLE_WORDS);
  while (words.length > 1 && codePoints(words.join(" ")) > MAX_TITLE_CHARS) words.pop();
  // "Landing page for a" reads broken: a cut title never ends on a connector.
  while (
    words.length > 1 &&
    DANGLING_CONNECTORS.has((words.at(-1) ?? "").replace(TRAILING_PUNCTUATION, "").toLowerCase())
  ) {
    words.pop();
  }
  // Code points, not UTF-16 units: a hard cut of one over-long word never splits a character.
  // The cut is cleaned again (it can end on punctuation or expose a quote pair); cleaning
  // never lengthens a title, so the result still fits and is a fixed point.
  return cleanTitle(Array.from(words.join(" ")).slice(0, MAX_TITLE_CHARS).join(""));
}

/** Characters counted in code points, the same unit the last-resort cut uses. */
export function fitsTitleLimits(title: string): boolean {
  return codePoints(title) <= MAX_TITLE_CHARS && title.split(" ").length <= MAX_TITLE_WORDS;
}

function codePoints(text: string): number {
  return Array.from(text).length;
}

/**
 * First line only; no wrapping quotes, markdown, "Title:" prefix, emoji, or
 * trailing punctuation. No length cap. Strips to a fixed point, so
 * cleanTitle(cleanTitle(x)) === cleanTitle(x); quotes inside the title stay.
 */
export function cleanTitle(raw: string): string | null {
  // Models sometimes add an explanation on the next line — the title is the first line.
  let t = raw.trim().split(/\r?\n/, 1)[0] ?? "";
  t = t.replace(EMOJI, " ").replace(/\*+/g, "").replace(/\s+/g, " ").trim();
  for (let prev = ""; prev !== t; ) {
    prev = t;
    // A leading markdown heading marker — titles derived from a doc's H1
    // otherwise keep the literal "# " (prod 2026-05-27).
    t = t.replace(/^#{1,6}\s+/, "");
    // A leading "Title:" / "Назва:" the model occasionally prepends (sometimes twice).
    t = t.replace(/^(title|назва|заголовок)\s*[:—-]\s*/i, "");
    t = t.replace(TRAILING_PUNCTUATION, "");
    t = unwrapQuotes(t).trim();
  }
  return t || null;
}

/** `"Logo ideas"` → `Logo ideas`; `Review "Q3 plan"` and `"Q3" vs "Q4"` stay as they are. */
function unwrapQuotes(t: string): string {
  const [open = "", ...rest] = Array.from(t);
  const close = rest.pop() ?? "";
  if (!close || !QUOTE_PAIRS[open]?.includes(close)) return t;
  // A quote char inside means the first and last quotes belong to different pairs.
  if (rest.some((c) => c === open || c === close)) return t;
  return rest.join("");
}

export function buildHistoryForPrompt(history: TitleHistoryMessage[]): TitleHistoryMessage[] {
  // Keep the most recent N — the latest user message is usually the
  // strongest signal of the current intent.
  const recent = history.slice(-MAX_HISTORY_MESSAGES);
  const trimmed: TitleHistoryMessage[] = [];
  let total = 0;
  for (let i = recent.length - 1; i >= 0; i--) {
    const msg = recent[i]!;
    const text = msg.text.trim();
    if (!text) continue;
    const clipped = text.length > PER_MESSAGE_CHAR_CAP ? `${text.slice(0, PER_MESSAGE_CHAR_CAP)}…` : text;
    if (total + clipped.length > MAX_TOTAL_CHARS) break;
    trimmed.push({ role: msg.role, text: clipped });
    total += clipped.length;
  }
  return trimmed.reverse();
}
