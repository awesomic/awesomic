/**
 * Copy-ready sections of an assistant reply.
 *
 * When an agent hands over text for the user to paste elsewhere — a Slack
 * message, an email, a post — it sets that text off between two horizontal
 * rules (`---`) with its own intro above and outro below. The chat shows such an
 * enclosed section as a card with its own Copy button, so the user copies
 * exactly the hand-over text instead of the whole reply.
 *
 * The copy comes from the reply's Markdown source, not from the rendered DOM:
 * the renderer folds a paragraph's line breaks into spaces, while a message
 * meant for pasting must keep every line as written.
 *
 * Fences and rules use the renderer's own grammar from `markdown.ts`, and the
 * caller passes the same (linkified) source it renders, so section `i` here is
 * the content the renderer draws between its `i`th and `i + 1`th `<hr>`.
 */
import { FENCED_CODE_BLOCK, HORIZONTAL_RULE, replaceMarkdownLinks } from "./markdown";

/**
 * Plain text of every section enclosed by two consecutive horizontal rules, in
 * order. A reply with `n` rules yields `n - 1` entries; an entry is `""` when
 * the rules enclose nothing to copy.
 */
export function ruleEnclosedCopyTexts(markdown: string): string[] {
  const fenced = fencedLineIndexes(markdown);
  const lines = markdown.split("\n");
  const ruleLines: number[] = [];
  lines.forEach((line, index) => {
    if (!fenced.has(index) && HORIZONTAL_RULE.test(line.trim())) ruleLines.push(index);
  });

  const sections: string[] = [];
  for (let i = 0; i + 1 < ruleLines.length; i += 1) {
    const start = (ruleLines[i] ?? 0) + 1;
    const end = ruleLines[i + 1] ?? start;
    sections.push(markdownToPlainText(lines.slice(start, end).join("\n")));
  }
  return sections;
}

/**
 * Markdown as text a person would paste into a messenger: fences dropped around
 * code, heading marks and emphasis removed, bullets drawn as `•` (indent kept),
 * numbered items kept, a link shown as its label followed by its address, line
 * breaks and emoji kept. Leading and trailing blank lines are trimmed.
 */
export function markdownToPlainText(markdown: string): string {
  let text = "";
  let cursor = 0;
  for (const match of fencedCodeBlocks(markdown)) {
    text += plainLines(markdown.slice(cursor, match.index));
    // Text sharing the opening line with the fence stays its own line.
    if (text !== "" && !text.endsWith("\n")) text += "\n";
    text += unlinkifyBareUrls(match[2] ?? "");
    cursor = match.index + match[0].length;
    if (cursor < markdown.length && markdown[cursor] !== "\n") {
      text += "\n";
      while (markdown[cursor] === " ") cursor += 1;
    }
  }
  text += plainLines(markdown.slice(cursor));

  const out = text.split("\n").map((line) => line.trimEnd());
  while (out.length > 0 && out[0] === "") out.shift();
  while (out.length > 0 && out[out.length - 1] === "") out.pop();
  return out.join("\n");
}

function plainLines(markdown: string): string {
  return markdown.split("\n").map(plainLine).join("\n");
}

function plainLine(rawLine: string): string {
  const line = rawLine.replace(/\r$/, "");
  const trimmed = line.trim();
  const heading = /^#{1,3}\s+(.+)$/.exec(trimmed);
  if (heading) return plainInline(heading[1] ?? "");
  const bullet = /^(\s*)[-*]\s+(.+)$/.exec(line);
  if (bullet) return `${bullet[1] ?? ""}• ${plainInline(bullet[2] ?? "")}`;
  return plainInline(line.trimEnd());
}

function plainInline(text: string): string {
  const withoutImages = text.replace(/!\[([^[\]]*)\]\([^)\s]*\)/g, "$1");
  return (
    replaceMarkdownLinks(withoutImages, (label, href) => (label === href ? href : `${label} (${href})`))
      // Emphasis and code spans the renderer formats. Single-asterisk emphasis must hug
      // its text, so a literal `*` (`5 * 3 * 2`, `4*`) reaches the clipboard as written.
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/(?<![\w*])\*(?=\S)([^*\n]*?\S)\*(?![\w*])/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
  );
}

/** Lines a closed fence covers, opening and closing marker lines included. */
function fencedLineIndexes(markdown: string): Set<number> {
  const lines = new Set<number>();
  for (const match of fencedCodeBlocks(markdown)) {
    const first = lineIndexAt(markdown, match.index);
    const last = first + match[0].split("\n").length - 1;
    for (let index = first; index <= last; index += 1) lines.add(index);
  }
  return lines;
}

/** A fresh matcher per call, so the shared pattern's `lastIndex` never leaks between scans. */
function fencedCodeBlocks(markdown: string): IterableIterator<RegExpMatchArray & { index: number }> {
  return markdown.matchAll(new RegExp(FENCED_CODE_BLOCK.source, "g")) as IterableIterator<
    RegExpMatchArray & { index: number }
  >;
}

/**
 * `linkifyBareUrls` also wraps a URL inside a fence as `[url](url)`; inside code
 * the copy keeps the URL the agent wrote.
 */
function unlinkifyBareUrls(code: string): string {
  return code.replace(/\[(https?:\/\/[^\s\]]+)\]\(\1\)/g, "$1");
}

function lineIndexAt(text: string, offset: number): number {
  let count = 0;
  for (let index = 0; index < offset; index += 1) if (text[index] === "\n") count += 1;
  return count;
}
