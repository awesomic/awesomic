import { markdownToPlainText } from "./copy-ready-sections";

/** A teaser is the lead of a reply, never more than about two phone lines. */
const SUB_AGENT_TEASER_MAX_CHARS = 160;
/** A reply longer than this is cut to a fixed height in its Result block (see `SubAgentResult`). */
const SUB_AGENT_LONG_RESULT_CHARS = 2000;
/** A lead sentence shorter than this ("Done.") is read together with the next one. */
const MIN_LEAD_CHARS = 20;

interface SubAgentTeaser {
  /** One line of plain text: no markdown, no list marks, no line breaks. */
  text: string;
  /** The reply says more than the teaser does. */
  truncated: boolean;
}

/** The lead needs only the start of a reply; the cap also bounds every pass below. */
const MAX_SOURCE_CHARS = 6000;

/** A fence opener: three or more backticks (none after them on the line) or tildes, after any indent or a list marker. */
function fenceOpener(line: string): string | null {
  const marker = /^[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+)?(`{3,}|~{3,})/.exec(line)?.[1];
  if (!marker) return null;
  return marker[0] === "`" && line.slice(line.indexOf(marker) + marker.length).includes("`") ? null : marker;
}

/** A fence closer is the marker alone on its line: a list prefix inside a block is code, not a closer. */
function fenceCloser(line: string): string | null {
  return /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1] ?? null;
}

function isDelimiterRow(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.includes("-") && trimmed.includes("|") && /^[|:\- \t]+$/.test(trimmed);
}

function isRule(line: string): boolean {
  const compact = line.replace(/[ \t]/g, "");
  return /^(?:-{3,}|\*{3,}|_{3,})$/.test(compact);
}

/** A heading's text without its closing `#`s: only hashes after a space or tab count, so `C#` stays. */
function headingText(raw: string): string {
  const text = raw.trimEnd();
  let end = text.length;
  while (end > 0 && text[end - 1] === "#") end -= 1;
  const closing = end < text.length && end > 0 && (text[end - 1] === " " || text[end - 1] === "\t");
  return closing ? text.slice(0, end).trimEnd() : text;
}

/**
 * Markdown a one-line lead cannot carry: code blocks, tables, quotes and rules go; a heading
 * reads as its own sentence. Line by line, so no pattern can run away on a hostile reply.
 */
function withoutStructure(markdown: string): { text: string; dropped: boolean } {
  const lines = markdown.slice(0, MAX_SOURCE_CHARS).split(/\r?\n/);
  const kept: string[] = [];
  let dropped = markdown.length > MAX_SOURCE_CHARS;
  let fence: string | null = null;
  let inTable = false;
  for (const [index, raw] of lines.entries()) {
    // Quotes carry their own blocks: read a line without its `>` prefix.
    const line = raw.replace(/^ {0,3}> ?/, "");
    if (fence !== null) {
      const closer = fenceCloser(line);
      if (closer && closer[0] === fence[0] && closer.length >= fence.length) fence = null;
      dropped = true;
      continue;
    }
    const opener = fenceOpener(line);
    if (opener) {
      fence = opener;
      dropped = true;
      continue;
    }
    const trimmed = line.trim();
    if (trimmed === "") {
      inTable = false;
      kept.push("");
      continue;
    }
    // A table without outer pipes is a header row above its delimiter row; its body rows follow, up to a line with no pipe.
    if (inTable && line.includes("|")) {
      dropped = true;
      continue;
    }
    inTable = false;
    if (line.includes("|") && isDelimiterRow(lines[index + 1] ?? "")) {
      inTable = true;
      dropped = true;
      continue;
    }
    if (trimmed.startsWith("|") && trimmed.endsWith("|")) {
      dropped = true;
      continue;
    }
    // A rule is only a divider: nothing is lost by dropping it.
    if (isRule(line)) continue;
    const heading = /^ {0,3}#{1,6}[ \t]+(.*)$/.exec(line);
    if (heading) {
      const text = headingText(heading[1] ?? "");
      if (text !== "") kept.push(/[.!?:…]$/.test(text) ? text : `${text}.`);
      continue;
    }
    kept.push(line);
  }
  return { text: kept.join("\n"), dropped };
}

/** `[label](target)` and `![alt](target)`: a label of up to 200 characters ends at the first `](`; the target may hold one level of parentheses. */
const MARKDOWN_LINK = /!?\[((?:(?!\]\().){0,200}?)\]\((?:<[^>\n]*>|(?:[^()\s]|\([^()\s]*\))*)\)/g;

// A bare `-`/`*` at the end of a line is an empty item; a bare `42.` is prose, so a number needs a space after it.
const LIST_MARK = /^[ \t]*(?:•|[-*+](?:[ \t]|$)|\d+[.)][ \t])[ \t]*/;
/** A line is finished by a full stop (then any closing bracket or quote) or by `:;,`; a bare `)` does not finish it. */
const SENTENCE_END = /(?:[.!?…][)"'”»\]]*|[:;,])$/;

/**
 * One line of plain text from markdown: structure dropped, link targets and list marks removed.
 * An item or paragraph that ends without punctuation gets a full stop, so items read as sentences.
 */
function flatten(markdown: string): { text: string; dropped: boolean } {
  const { text: kept, dropped } = withoutStructure(markdown);
  const plain = markdownToPlainText(kept.replace(MARKDOWN_LINK, "$1"))
    .replace(/\s\((?:https?:\/\/|www\.)[^\s)]+\)/g, "")
    .replace(/(`{2,})([^`\n]+?)\1/g, "$2");
  const lines: string[] = [];
  let gap = false;
  for (const raw of plain.split("\n")) {
    if (raw.trim() === "") {
      gap = true;
      continue;
    }
    const mark = LIST_MARK.exec(raw);
    const text = mark ? raw.slice(mark[0].length) : raw;
    if (mark && text.trim() === "") {
      gap = true;
      continue;
    }
    const previous = lines.at(-1);
    if (previous !== undefined && !SENTENCE_END.test(previous) && (gap || mark))
      lines[lines.length - 1] = `${previous}.`;
    lines.push(text.trim());
    gap = false;
  }
  return { text: lines.join(" ").replace(/\s+/g, " ").trim(), dropped };
}

/** Sentences of one flattened line, ends kept; a full stop inside `v1.2` or `out/` does not split. */
function sentences(line: string): string[] {
  return line.split(/(?<=[.!?…])\s+(?=[\p{Lu}\p{N}"'“([])/u);
}

function cutAtWord(text: string, max: number): string {
  if (text.length <= max) return text;
  // Cut on code points, so an emoji is never split into a lone surrogate.
  let room = "";
  for (const char of text) {
    if (room.length + char.length > max - 1) break;
    room += char;
  }
  const space = room.lastIndexOf(" ");
  return `${(space > max / 2 ? room.slice(0, space) : room).trimEnd().replace(/[,;:\-–—]$/, "")}…`;
}

/**
 * The lead of a sub-agent's reply for a collapsed card: markdown removed, whole
 * sentences while they fit in `maxChars`, a word-boundary cut with `…` when even
 * the first one does not. Replies lead with the outcome, so the lead beats the tail.
 */
export function subAgentTeaser(markdown: string, maxChars: number = SUB_AGENT_TEASER_MAX_CHARS): SubAgentTeaser | null {
  const { text: line, dropped } = flatten(markdown);
  if (line === "") return null;
  // A dropped table or code block means the reply says more than the teaser, even when the words fit.
  if (line.length <= maxChars) return { text: line, truncated: dropped };
  let text = "";
  for (const sentence of sentences(line)) {
    const next = text === "" ? sentence : `${text} ${sentence}`;
    if (next.length > maxChars) {
      if (text.length < MIN_LEAD_CHARS) text = next;
      break;
    }
    text = next;
  }
  return { text: cutAtWord(text, maxChars), truncated: true };
}

/** A reply the teaser already shows whole: one short paragraph, no structure to unfold. */
export function isShortSubAgentReply(markdown: string, maxChars: number = SUB_AGENT_TEASER_MAX_CHARS): boolean {
  const trimmed = markdown.trim();
  return trimmed.length <= maxChars && !trimmed.includes("\n");
}

/** A reply long enough that its Result block is height-capped. */
export function isLongSubAgentReply(markdown: string): boolean {
  return markdown.length > SUB_AGENT_LONG_RESULT_CHARS;
}
