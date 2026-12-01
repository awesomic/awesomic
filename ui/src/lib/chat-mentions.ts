/**
 * Project and teammate mentions in chat messages.
 *
 * A mention is stored verbatim in the user message text as a markdown-style
 * link: `[@Dev Website](/projects/<uuid>)` or `[@Ann](/u/<uuid>)`. The server
 * parses the same tokens to notify tagged teammates; the agent reads project
 * tokens as Studio project links.
 *
 * The composer never shows raw tokens: the editor holds plain `@Name` text plus
 * the list of picked mentions, and `serializeComposerMentions` swaps each
 * still-present `@Name` for its token at send time.
 */

/**
 * Canonical mention token. Keep byte-identical with the twin in
 * `worker-engine/src/shared/chat-mentions.ts` — separate Bun/Vite packages
 * cannot share a module. A focused test pins the source string.
 */
export const CHAT_MENTION_RE =
  // biome-ignore lint/complexity/noUselessEscapeInRegex: byte-identical twin of worker-engine/src/shared/chat-mentions.ts
  /\[@([^\[\]\n]{1,120})\]\(\/(projects|u)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\)/gi;

export const CHAT_MENTION_NAME_MAX = 120;

export type ChatMentionKind = "project" | "person";

export interface ComposerMention {
  kind: ChatMentionKind;
  id: string;
  name: string;
}

export type ChatMentionSegment =
  | { kind: "text"; text: string }
  | { kind: "mention"; mentionKind: ChatMentionKind; id: string; name: string; raw: string };

export interface ComposerMentionQuery {
  /** Index of the `@`. */
  start: number;
  /** End of the word the cursor sits in. */
  end: number;
  /** Text between the `@` and the cursor. */
  query: string;
}

const MENTION_QUERY_MAX = 48;
const MENTION_PATH: Record<ChatMentionKind, string> = { project: "projects", person: "u" };
// A picked `@Name` only counts as a whole word: not glued to a word before it
// (emails, `x@Ann`) and not continued by one after it (`@Anna`).
const MENTION_LEADING_BOUNDARY_RE = /[\s(]/;
const MENTION_WORD_CHAR_RE = /[\p{L}\p{N}_-]/u;

function mentionKindForPath(path: string): ChatMentionKind {
  return path.toLowerCase() === "projects" ? "project" : "person";
}

/** Strip characters the token grammar forbids and cap the name length. */
export function sanitizeChatMentionName(name: string): string {
  return name.replace(/[[\]]/g, "").replace(/\s+/g, " ").trim().slice(0, CHAT_MENTION_NAME_MAX).trim();
}

export function chatMentionToken(mention: ComposerMention): string {
  return `[@${sanitizeChatMentionName(mention.name)}](/${MENTION_PATH[mention.kind]}/${mention.id.toLowerCase()})`;
}

/** Split message text into plain runs and mention tokens, for rendering. */
export function segmentChatMentions(text: string): ChatMentionSegment[] {
  const segments: ChatMentionSegment[] = [];
  let cursor = 0;
  for (const match of text.matchAll(CHAT_MENTION_RE)) {
    const index = match.index ?? 0;
    if (index > cursor) segments.push({ kind: "text", text: text.slice(cursor, index) });
    segments.push({
      kind: "mention",
      mentionKind: mentionKindForPath(match[2] ?? ""),
      id: (match[3] ?? "").toLowerCase(),
      name: match[1] ?? "",
      raw: match[0],
    });
    cursor = index + match[0].length;
  }
  if (cursor === 0) return [{ kind: "text", text }];
  if (cursor < text.length) segments.push({ kind: "text", text: text.slice(cursor) });
  return segments;
}

/** Message text for titles, previews, and notifications: each token becomes `@name`. */
export function chatMentionsToPlainText(text: string): string {
  return text.replace(CHAT_MENTION_RE, (_raw, name: string) => `@${name}`);
}

/**
 * A token the server's preview cap cut off at the very end of the text
 * (`[@Name](/projects/0e7c`, `[@Na`). It no longer matches the full token, so
 * it would show raw; it reads as `@Name` instead.
 */
const TRUNCATED_TRAILING_MENTION_RE = /\[@([^[\]\n]{0,120})(?:\](?:\(\/[^)\s]*)?)?$/;

/**
 * `chatMentionsToPlainText` for a server preview capped at `maxChars` (list brief and latest
 * line). Only text the cap really cut — exactly `maxChars` characters, counted like Postgres
 * `left()` by code point — can end in a cut-off token; shorter text keeps a literal `[@ops]`.
 */
export function chatMentionPreviewToPlainText(text: string, maxChars: number): string {
  const plain = chatMentionsToPlainText(text);
  if (Array.from(text).length < maxChars) return plain;
  return plain.replace(TRUNCATED_TRAILING_MENTION_RE, (_raw, name: string) => `@${name}`);
}

/**
 * The `@query` being typed before the cursor, or null when the menu should be closed.
 * Text that continues an already-picked `@Name` past a space is the message, not a new
 * query: `@Ann hi` must not reopen the menu on "Ann Hill".
 */
export function findComposerMentionQuery(
  text: string,
  cursor: number,
  picked: readonly ComposerMention[] = [],
): ComposerMentionQuery | null {
  const boundedCursor = Math.max(0, Math.min(cursor, text.length));
  const beforeCursor = text.slice(0, boundedCursor);
  const atIndex = beforeCursor.lastIndexOf("@");
  if (atIndex < 0) return null;
  if (atIndex > 0 && !/\s/.test(beforeCursor[atIndex - 1] ?? "")) return null;
  const query = beforeCursor.slice(atIndex + 1);
  if (query.length > MENTION_QUERY_MAX || /[\n@[\]]/.test(query)) return null;
  if (/^\s|\s$/.test(query)) return null;
  if (picked.some((mention) => query.startsWith(`${mention.name} `))) return null;
  const trailing = /^[^\s@[\]]*/.exec(text.slice(boundedCursor))?.[0] ?? "";
  return { start: atIndex, end: boundedCursor + trailing.length, query };
}

/** Replace the typed `@query` with `@Name ` and return the cursor after it. */
export function replaceComposerMentionQuery(
  text: string,
  query: ComposerMentionQuery,
  name: string,
): { value: string; cursor: number } {
  const mention = `@${sanitizeChatMentionName(name)}`;
  const value = `${text.slice(0, query.start)}${mention} ${text.slice(query.end).replace(/^[^\S\n]*/, "")}`;
  return { value, cursor: query.start + mention.length + 1 };
}

interface MentionReplacement {
  start: number;
  end: number;
  tokenLength: number;
}

/**
 * Swap every still-present picked `@Name` for its token. Mentions whose text
 * was deleted or edited are dropped. `mapIndex` moves an index in the composer
 * text (skill/attachment placements) to the serialized text; an index inside a
 * mention lands right after its token.
 */
export function serializeComposerMentions(
  text: string,
  mentions: readonly ComposerMention[],
): { text: string; mapIndex: (index: number) => number } {
  const candidates = [...mentions]
    .map((mention) => ({ mention, name: sanitizeChatMentionName(mention.name) }))
    .filter((candidate) => candidate.name.length > 0)
    .sort((a, b) => b.name.length - a.name.length);
  if (candidates.length === 0) return { text, mapIndex: (index) => index };

  const replacements: MentionReplacement[] = [];
  let out = "";
  let cursor = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== "@") continue;
    if (index > 0 && !MENTION_LEADING_BOUNDARY_RE.test(text[index - 1] ?? "")) continue;
    const hit = candidates.find(
      ({ name }) => text.startsWith(name, index + 1) && !MENTION_WORD_CHAR_RE.test(text[index + 1 + name.length] ?? ""),
    );
    if (!hit) continue;
    const end = index + 1 + hit.name.length;
    const token = chatMentionToken(hit.mention);
    out += text.slice(cursor, index) + token;
    replacements.push({ start: index, end, tokenLength: token.length });
    cursor = end;
    index = end - 1;
  }
  if (replacements.length === 0) return { text, mapIndex: (index) => index };
  out += text.slice(cursor);

  const mapIndex = (index: number): number => {
    let growth = 0;
    for (const replacement of replacements) {
      if (index <= replacement.start) break;
      if (index < replacement.end) return replacement.start + growth + replacement.tokenLength;
      growth += replacement.tokenLength - (replacement.end - replacement.start);
    }
    return index + growth;
  };
  return { text: out, mapIndex };
}

/** Picked mentions whose `@Name` is still in the composer text. */
export function pruneComposerMentions(text: string, mentions: readonly ComposerMention[]): ComposerMention[] {
  return mentions.filter((mention) => serializeComposerMentions(text, [mention]).text !== text);
}

/**
 * Picked mentions after picking `mention`. One `@Name` in the text can only stand
 * for one mention, so an earlier pick with the same name (two "Ann"s, or a person
 * and a project sharing a name) is dropped: the last pick wins.
 */
export function addComposerMention(mentions: readonly ComposerMention[], mention: ComposerMention): ComposerMention[] {
  const name = sanitizeChatMentionName(mention.name);
  return [
    ...mentions.filter(
      (item) => !(item.kind === mention.kind && item.id === mention.id) && sanitizeChatMentionName(item.name) !== name,
    ),
    { ...mention, name },
  ];
}

/**
 * The composer form of wire text: each token becomes `@Name` and joins the
 * picked mentions, so `serializeComposerMentions` turns it back into the token.
 * Two tokens sharing a name collapse to the later one, as a pick would.
 */
export function deserializeComposerMentions(text: string): { text: string; mentions: ComposerMention[] } {
  let mentions: ComposerMention[] = [];
  let plain = "";
  for (const segment of segmentChatMentions(text)) {
    if (segment.kind === "text") {
      plain += segment.text;
      continue;
    }
    plain += `@${segment.name}`;
    mentions = addComposerMention(mentions, { kind: segment.mentionKind, id: segment.id, name: segment.name });
  }
  return { text: plain, mentions };
}

/** Wire text after its plain `@Name` form was edited to `nextPlain`: surviving mentions keep their tokens. */
export function editComposerMentionText(wireText: string, nextPlain: string): string {
  return serializeComposerMentions(nextPlain, deserializeComposerMentions(wireText).mentions).text;
}
