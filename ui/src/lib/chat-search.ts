/**
 * Search inside one open chat. A long chat draws only the rows near the screen,
 * so the browser's own find misses the rest: this searches the loaded history
 * itself, and the chat jumps to a match whether or not its row is drawn.
 *
 * What counts is the text a reader sees in a message, projected the way it is
 * drawn: an assistant reply as plain text with each link read as its label,
 * a web image as its link text and a project image as no text, and fenced code
 * as written; a prompt without its hidden remix reference and with
 * mention tokens read as `@Name`, and an instant read as written — the reply
 * and the read with machine paths shortened (`displayPaths`), as drawn. Tool
 * activity, file cards, questions and notices are not searched — they are
 * collapsed activity or fixed copy, not the conversation — and neither are the
 * chips inside a prompt (skills, attachments), which carry
 * `CHAT_SEARCH_SKIP_DATA_ATTRIBUTE`.
 */
import type { AgentEventEnvelope } from "../api/agent-session";
import type { TaskConversationItem } from "../api/task-conversation";
import { agentFusionMentionLabel, segmentAgentFusionMentions } from "./agent-fusion-ui";
import { isSubagentEnvelope } from "./agent-transcript-groups";
import { segmentChatMentions } from "./chat-mentions";
import { markdownToPlainText } from "./copy-ready-sections";
import { displayPaths } from "./display-paths";
import {
  FENCED_CODE_BLOCK,
  HORIZONTAL_RULE,
  isTableDelimiter,
  isTableRow,
  replaceMarkdownLinks,
  splitTableRow,
} from "./markdown";
import { extractTrendRemixReference } from "./trend-copy-prompt";

/**
 * Marks the element of a drawn row that holds its searched text. Only text
 * inside it is highlighted, so chrome around a message (author, time, buttons)
 * never takes the highlight from the counted occurrence.
 */
export const CHAT_SEARCH_BODY_DATA_ATTRIBUTE = "data-chat-search-body";
/**
 * The store item a drawn message belongs to. Both views that draw messages set
 * it — the history timeline, and the live view that draws the turn it owns —
 * so a searched body is found whichever of them drew it.
 */
export const CONVERSATION_ITEM_ID_DATA_ATTRIBUTE = "data-conversation-item-id";
/** Marks a chip drawn inside the searched text that is not part of the counted text (a skill, an attachment). */
export const CHAT_SEARCH_SKIP_DATA_ATTRIBUTE = "data-chat-search-skip";

/** `![alt](target)`, the same shape `markdownToPlainText` reads. */
const MARKDOWN_IMAGE = /!\[([^[\]]*)\]\(([^)\s]*)\)/g;
/** Code the renderer draws keeps its paths whole (`CODE_DISPLAY` in assistant-markdown.tsx). */
const CODE_PATHS = { shorten: false } as const;

/** An inline code span: drawn as written, so images and links inside it stay text. */
const INLINE_CODE = /`[^`\n]+`/g;

/** Stands in for an inline code span while the rest is projected: a Private Use character pair nobody types. */
const CODE_SLOT_MARK = "";
const CODE_SLOT = /(\d+)/g;

/**
 * Images and links as drawn, outside inline code: a web image as its link text,
 * a project image as none, a link as its label. Each code span is set aside as a
 * slot (`codes`), so no later step rewrites what the renderer draws as written.
 */
function drawnInline(markdown: string, codes: string[]): string {
  let text = "";
  let cursor = 0;
  const rewrite = (part: string) =>
    replaceMarkdownLinks(
      part.replace(MARKDOWN_IMAGE, (_raw, alt: string, src: string) => (/^https?:\/\//i.test(src) ? alt || src : "")),
      (label) => label,
    );
  for (const code of markdown.matchAll(INLINE_CODE)) {
    text += `${rewrite(markdown.slice(cursor, code.index))}${CODE_SLOT_MARK}${codes.length}${CODE_SLOT_MARK}`;
    // Drawn as written, its machine paths read plainly but whole, as the renderer's code.
    codes.push(displayPaths(code[0].slice(1, -1), CODE_PATHS));
    cursor = code.index + code[0].length;
  }
  return text + rewrite(markdown.slice(cursor));
}

/**
 * Block marks as drawn: a rule is no text, a quote loses its `>`, and a table —
 * read with `renderMarkdown`'s own grammar (a header row over a delimiter row,
 * then rows while they hold a pipe) — loses its delimiter row and draws each
 * cell as its own block (a line each). Pipe or dash lines that form no table,
 * and `--`/`==` lines (the renderer has no underlined headings), are text.
 */
function drawnBlocks(markdown: string): string {
  const lines = markdown.split("\n");
  const drawn: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const trimmed = line.trim();
    if (isTableRow(trimmed) && isTableDelimiter(lines[index + 1]?.trim() ?? "")) {
      drawn.push(...splitTableRow(trimmed));
      for (index += 2; index < lines.length && isTableRow(lines[index]?.trim() ?? ""); index += 1)
        drawn.push(...splitTableRow(lines[index] ?? ""));
      index -= 1;
      continue;
    }
    if (!HORIZONTAL_RULE.test(trimmed)) drawn.push(line.replace(/^\s*(?:>\s?)+/, ""));
  }
  return drawn.join("\n");
}

/**
 * Prose as the renderer draws it (`renderMarkdownImage`, the link and block
 * renderers): images and links as drawn, block marks dropped, plain text with
 * paths shortened. A row the reader has seen is counted from its drawn DOM
 * text instead (see `findChatSearchMatches`); this projection is for the rows
 * not drawn yet.
 */
function drawnProse(markdown: string): string {
  const codes: string[] = [];
  const plain = displayPaths(markdownToPlainText(drawnBlocks(drawnInline(markdown, codes))));
  return plain.replace(CODE_SLOT, (_slot, index: string) => codes[Number(index)] ?? "");
}

/** An assistant reply as drawn: prose through `drawnProse`, a fenced block as written, paths kept whole. */
function drawnReplyText(markdown: string): string {
  const parts: string[] = [];
  let cursor = 0;
  for (const fence of markdown.matchAll(new RegExp(FENCED_CODE_BLOCK.source, "g"))) {
    parts.push(drawnProse(markdown.slice(cursor, fence.index)));
    parts.push(displayPaths(fence[2] ?? "", CODE_PATHS));
    cursor = fence.index + fence[0].length;
  }
  parts.push(drawnProse(markdown.slice(cursor)));
  return parts.join("\n");
}

/**
 * A prompt as drawn (as typed, paths included): the remix reference Studio
 * hides, removed; a person tag read as `@Name` and a project tag as its name;
 * a Fusion tag as its label.
 */
function drawnPromptText(text: string): string {
  return segmentChatMentions(extractTrendRemixReference(text)?.text ?? text)
    .map((segment) =>
      segment.kind === "mention"
        ? // A project pill draws its name; a person pill draws `@` and the name.
          segment.mentionKind === "project"
          ? segment.name
          : `@${segment.name}`
        : segmentAgentFusionMentions(segment.text)
            .map((part) => (part.kind === "mention" ? agentFusionMentionLabel(part) : part.text))
            .join(""),
    )
    .join("");
}

/**
 * The loaded rows the chat draws, in store order: what search counts. The
 * history timeline draws its own items. While the live view owns a turn, the
 * timeline leaves that turn's rows to it, and the live view draws the turn's
 * own messages as chat rows — of its instant reads, only the latest. While it
 * owns the turn, a sub-agent's messages (Fusion participants included) are not
 * chat rows: they fold into the Work Preview card or a collapsed activity
 * group, so they are not counted; once the history timeline draws them as rows
 * (after a reload), they are its items and are counted. A row counted but
 * drawn nowhere would be a match nothing can show.
 */
export function chatSearchItems({
  items,
  timelineItems,
  liveEnvelopes,
}: {
  /** Every loaded row in the store. */
  items: readonly TaskConversationItem[];
  /** The rows the history timeline draws. */
  timelineItems: readonly TaskConversationItem[];
  /** The envelopes the live view holds for the turn it owns. */
  liveEnvelopes: readonly AgentEventEnvelope[];
}): readonly TaskConversationItem[] {
  const drawn = new Set(timelineItems.map((item) => item.id));
  let latestInstantRead: AgentEventEnvelope | undefined;
  for (const envelope of liveEnvelopes) if (envelope.content.type === "boot_note") latestInstantRead = envelope;
  for (const envelope of liveEnvelopes) {
    if (isSubagentEnvelope(envelope)) continue;
    if (envelope.content.type === "boot_note" && envelope !== latestInstantRead) continue;
    drawn.add(envelope.id);
  }
  return items.every((item) => drawn.has(item.id)) ? items : items.filter((item) => drawn.has(item.id));
}

/** One occurrence: the row it is in, and its place among that row's occurrences in reading order. */
export interface ChatSearchMatch {
  itemId: string;
  occurrence: number;
}

export function chatSearchMatchKey(match: ChatSearchMatch): string {
  return `${match.itemId}:${match.occurrence}`;
}

/** The row a match key names (an item id may itself hold `:`; the occurrence never does). */
export function chatSearchMatchRow(key: string): string {
  return key.slice(0, key.lastIndexOf(":"));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The one matcher behind counting and highlighting, so a counted match is the
 * one that gets marked. Case-insensitive; a typed space matches any whitespace
 * run (a line break, a block boundary, a non-breaking space). Null for a blank
 * query.
 */
export function chatSearchPattern(query: string): RegExp | null {
  const words = query.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return null;
  return new RegExp(words.map(escapeRegExp).join("\\s+"), "giu");
}

// Items are kept by identity across live merges, so each row's text is projected once.
const searchableTextByItem = new WeakMap<TaskConversationItem, string>();

function searchableText(item: TaskConversationItem): string {
  const cached = searchableTextByItem.get(item);
  if (cached !== undefined) return cached;
  let text = "";
  if (item.type === "instant_read") text = displayPaths(item.text);
  else if (item.type === "message" && !(item.role === "user" && item.continuation)) {
    text = item.role === "user" ? drawnPromptText(item.text) : drawnReplyText(item.text);
  }
  searchableTextByItem.set(item, text);
  return text;
}

function countOccurrences(text: string, pattern: RegExp): number {
  pattern.lastIndex = 0;
  let count = 0;
  while (pattern.exec(text) !== null) count += 1;
  return count;
}

/**
 * Every occurrence in the loaded rows, newest first: the last row's last
 * occurrence is match 1, and stepping forward walks up the chat, from where
 * the reader usually is toward where the chat began.
 *
 * `drawnText` gives a row's text as last read from the page (`readChatSearchBody`
 * over the same nodes the marks are built from). A row the reader has seen is
 * counted from it, so its count and its marks cannot disagree — whatever the
 * renderer shows (a roster name for a mention, a table, a renamed project). A row
 * never drawn falls back to the projection.
 */
export function findChatSearchMatches(
  items: readonly TaskConversationItem[],
  query: string,
  drawnText?: (item: TaskConversationItem) => string | undefined,
): ChatSearchMatch[] {
  const pattern = chatSearchPattern(query);
  if (!pattern) return [];
  const matches: ChatSearchMatch[] = [];
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (!item) continue;
    const text = drawnText?.(item) ?? searchableText(item);
    if (text === "") continue;
    const count = countOccurrences(text, pattern);
    for (let occurrence = count - 1; occurrence >= 0; occurrence -= 1) matches.push({ itemId: item.id, occurrence });
  }
  return matches;
}

/** The list the reader last saw for the current query, and where they were in it. */
export interface ShownChatSearchMatches {
  matches: readonly ChatSearchMatch[];
  index: number;
}

/**
 * Where the active match sits in `matches` (newest first). A row the reader
 * jumped to can turn out, once drawn, to hold fewer occurrences than counted
 * before: the reader stays on that row, on its nearest occurrence. A row left
 * with none gives way to the next older match, in the list the reader last saw
 * for this query (`shown`), that is still listed — else the nearest newer one.
 * It is found by match, not by position, so matches added or dropped elsewhere
 * in the same re-count do not move the reader. A reader at the top of that
 * list, or without `shown` (a new query), gets the newest match. -1 without
 * matches.
 */
export function activeChatSearchIndex(
  matches: readonly ChatSearchMatch[],
  activeKey: string | null,
  shown?: ShownChatSearchMatches,
): number {
  if (matches.length === 0) return -1;
  if (activeKey === null) return 0;
  const exact = matches.findIndex((match) => chatSearchMatchKey(match) === activeKey);
  if (exact >= 0) return exact;
  const itemId = chatSearchMatchRow(activeKey);
  const occurrence = Number(activeKey.slice(itemId.length + 1));
  // A row's occurrences run newest (highest) first: the first at or below the old one is the nearest.
  const sameRow = matches.findIndex((match) => match.itemId === itemId && match.occurrence <= occurrence);
  if (sameRow >= 0) return sameRow;
  if (!shown) return 0;
  // The reader's place: where their match sat in that list (the recorded index
  // can lag a key set in the same batch). At the top, they stay at the top.
  const at = shown.matches.findIndex((match) => chatSearchMatchKey(match) === activeKey);
  const place = at >= 0 ? at : shown.index;
  if (place <= 0) return 0;
  const indexByKey = new Map(matches.map((match, index) => [chatSearchMatchKey(match), index]));
  // The gone row has no key left in `matches` (else `sameRow` found it), so the walk skips it.
  const listed = (index: number): number | undefined => {
    const match = shown.matches[index];
    return match ? indexByKey.get(chatSearchMatchKey(match)) : undefined;
  };
  for (let index = place + 1; index < shown.matches.length; index += 1) {
    const found = listed(index);
    if (found !== undefined) return found;
  }
  for (let index = Math.min(place, shown.matches.length) - 1; index >= 0; index -= 1) {
    const found = listed(index);
    if (found !== undefined) return found;
  }
  return 0;
}

/**
 * How far a horizontal scroll box (a wide code block, a table) must scroll so a
 * match is in view: nothing when it already is, else enough to centre it.
 */
export function horizontalRevealOffset(
  box: { left: number; right: number },
  target: { left: number; right: number },
): number {
  if (target.left >= box.left && target.right <= box.right) return 0;
  return (target.left + target.right) / 2 - (box.left + box.right) / 2;
}

export function stepChatSearchIndex(current: number, total: number, direction: 1 | -1): number {
  if (total === 0) return 0;
  return (current + direction + total) % total;
}

/** A drawn text node, and whether a block boundary (a new paragraph, list item, cell) sits before it. */
export interface ChatSearchTextNode {
  text: string;
  breakBefore: boolean;
}

/** Where one match starts and ends, as text-node indexes and offsets within them. */
export interface ChatSearchSpan {
  startNode: number;
  startOffset: number;
  endNode: number;
  endOffset: number;
}

/**
 * A row's drawn text nodes read as one string — a block boundary as a line
 * break — and where each node starts in it. The one join behind both the drawn
 * text a row is counted from and the spans its marks are built from.
 */
export function joinChatSearchText(nodes: readonly ChatSearchTextNode[]): { joined: string; starts: number[] } {
  const starts: number[] = [];
  let joined = "";
  for (const node of nodes) {
    if (node.breakBefore && joined !== "") joined += "\n";
    starts.push(joined.length);
    joined += node.text;
  }
  return { joined, starts };
}

/**
 * Finds the matches in a row's drawn text. The nodes are read as one string, so
 * a match may cross inline markup (`**launch** plan`); a block boundary reads
 * as a line break, as the count's source text has one there. A match starts
 * and ends on a typed word, never on that break, so both ends land in a node.
 */
export function chatSearchSpans(nodes: readonly ChatSearchTextNode[], pattern: RegExp): ChatSearchSpan[] {
  const { joined, starts } = joinChatSearchText(nodes);
  const locate = (position: number, isEnd: boolean): [number, number] | null => {
    for (let index = 0; index < nodes.length; index += 1) {
      const start = starts[index] ?? 0;
      const end = start + (nodes[index]?.text.length ?? 0);
      if (isEnd ? position > start && position <= end : position >= start && position < end) {
        return [index, position - start];
      }
    }
    return null;
  };
  const spans: ChatSearchSpan[] = [];
  pattern.lastIndex = 0;
  for (let match = pattern.exec(joined); match !== null; match = pattern.exec(joined)) {
    const start = locate(match.index, false);
    const end = locate(match.index + match[0].length, true);
    if (start && end) spans.push({ startNode: start[0], startOffset: start[1], endNode: end[0], endOffset: end[1] });
  }
  return spans;
}

type ShortcutEvent = Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey"> & {
  getModifierState: (key: string) => boolean;
};

/**
 * ⌘F on Apple, Ctrl+F elsewhere, and nothing else: ⌘⇧F, ⌥⌘F and AltGr chords
 * keep their own meaning. The F letter decides on a Latin layout (Dvorak puts
 * it on another key); on a non-Latin one, where the key types another letter,
 * the physical F key does, as the browser's own find does.
 */
export function isChatSearchShortcut(event: ShortcutEvent, apple: boolean): boolean {
  if (event.getModifierState("AltGraph") || event.altKey || event.shiftKey) return false;
  if (apple ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey) return false;
  return /^[a-z]$/i.test(event.key) ? event.key.toLowerCase() === "f" : event.code === "KeyF";
}
