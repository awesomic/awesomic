/**
 * Minimal escape-first markdown renderer for DESIGN.md preview
 * (DesignMdEditor Preview tab, round-11). Deliberately tiny — we own
 * the full surface so we never pass user HTML through to innerHTML.
 *
 * Strategy:
 *   1. HTML-escape the input first so `<script>`, `<iframe>`, raw
 *      attributes, and any other HTML in the source is rendered as
 *      literal text, not executable markup.
 *   2. Then apply a small set of markdown-to-HTML transforms on the
 *      escaped text. Because escaping runs first, the transforms can
 *      only produce the tags this file emits — never user-supplied
 *      ones.
 *
 * Feature set (brand-tokens documents, not a full GFM implementation):
 *   - `#`, `##`, `###` headings
 *   - Fenced code blocks (```lang\n…\n```)
 *   - Inline code (`…`)
 *   - Unordered lists (`- ` / `* `)
 *   - Ordered lists (`1. `)
 *   - Bold (`**…**`) and italic (`*…*`)
 *   - Links (`[text](https://…)` or a same-origin relative path) — titles
 *     are dropped; any other scheme, a protocol-relative `//host`, or a
 *     target with a control character stays literal text (see renderInline).
 *   - GitHub-style pipe tables, each wrapped in a sideways-scroll region.
 *   - Blockquotes (`> `), one quote per run of consecutive `>` lines.
 *   - Horizontal rules (`---`).
 *   - Blank-line-delimited paragraphs
 *
 *   - Images (`![alt](path-or-https-url)`), only when the caller opts in with
 *     `{ images: true }` — the chat renders them as tappable inline images.
 *     Targets follow the same rules as links; anything else stays literal text.
 *
 * NOT supported: raw HTML, nested lists, footnotes.
 * If the editor ever needs any of those, swap to a reviewed library
 * (e.g. micromark + DOMPurify). Do not add raw-HTML pass-through here.
 */

import { BROWSER_TAB_LINK_SCHEME, parseBrowserTabLink } from "./browser-contract";

// Wrap bare http(s) URLs in markdown link syntax. URLs already used as a
// markdown link target (`](…)`) are left untouched. A backtick ends the URL:
// it is never part of one, and a URL quoted in a code span must leave the
// closing backtick to the span instead of linking to `…/%60`.
const BARE_HTTP_URL = /https?:\/\/[^\s<>"'`)\]]+/gi;
const BOLD_SCAN_TOKEN = new RegExp(`${BARE_HTTP_URL.source}|\\*\\*`, BARE_HTTP_URL.flags);

/**
 * Class of the scroll region around every rendered Markdown table. The table
 * keeps readable columns and this box scrolls sideways instead of crushing
 * cells; `index.css` owns the layout and the chat renderer rebuilds the box.
 */
export const MARKDOWN_TABLE_SCROLL_CLASS = "markdown-table-scroll";
const MARKDOWN_TABLE_SCROLL_OPEN = `<div class="${MARKDOWN_TABLE_SCROLL_CLASS}" tabindex="0" role="region" aria-label="Table">`;

export function linkifyBareUrls(raw: string): string {
  const boldClosingUrlOffsets = collectBoldClosingUrlOffsets(raw);
  return raw.replace(BARE_HTTP_URL, (url, offset: number) => {
    const end = offset + url.length;
    const isMarkdownLinkTarget = raw.slice(Math.max(0, offset - 2), offset) === "](";
    const isMarkdownLinkLabel = raw[offset - 1] === "[" && raw.slice(end, end + 2) === "](";
    if (isMarkdownLinkTarget || isMarkdownLinkLabel) return url;

    const trailingPunctuation = /[.,!?;:]+$/.exec(url)?.[0] ?? "";
    let cleanUrl = trailingPunctuation ? url.slice(0, -trailingPunctuation.length) : url;
    let closingBoldDelimiter = "";
    if (boldClosingUrlOffsets.has(offset) && cleanUrl.endsWith("**")) {
      cleanUrl = cleanUrl.slice(0, -2);
      closingBoldDelimiter = "**";
    }
    return `[${cleanUrl}](${cleanUrl})${closingBoldDelimiter}${trailingPunctuation}`;
  });
}

function maskForInlineScan(span: string): string {
  return span.replace(/[^\n]/g, " ");
}

function scanBoldClosingUrls(
  text: string,
  start: number,
  end: number,
  initialBold: boolean,
  offsets: Set<number>,
): boolean {
  let isBold = initialBold;
  for (const match of text.slice(start, end).matchAll(BOLD_SCAN_TOKEN)) {
    const token = match[0];
    if (/^https?:\/\//i.test(token)) {
      const trailingPunctuation = /[.,!?;:]+$/.exec(token)?.[0] ?? "";
      const cleanUrl = trailingPunctuation ? token.slice(0, -trailingPunctuation.length) : token;
      if (isBold && cleanUrl.endsWith("**")) {
        offsets.add(start + match.index);
        isBold = false;
      }
    } else {
      isBold = !isBold;
    }
  }
  return isBold;
}

function scanTableRowBoldClosingUrls(text: string, start: number, end: number, offsets: Set<number>): void {
  let cellStart = start;
  for (let index = start; index < end; index += 1) {
    if (text[index] !== "|") continue;
    scanBoldClosingUrls(text, cellStart, index, false, offsets);
    cellStart = index + 1;
  }
  scanBoldClosingUrls(text, cellStart, end, false, offsets);
}

function collectBoldClosingUrlOffsets(text: string): Set<number> {
  const withoutCode = text.replace(/```[\s\S]*?```|`[^`\n]*`/g, maskForInlineScan);
  const formattingText = replaceMarkdownLinks(withoutCode, (_label, _href, raw) => maskForInlineScan(raw));
  const offsets = new Set<number>();
  const lines = formattingText.split("\n");
  const tableLines = new Set<number>();
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]?.trim() ?? "";
    const delimiter = lines[index + 1]?.trim() ?? "";
    if (!isTableRow(line) || !isTableDelimiter(delimiter)) continue;
    tableLines.add(index);
    tableLines.add(index + 1);
    let row = index + 2;
    while (row < lines.length && isTableRow(lines[row]?.trim() ?? "")) {
      tableLines.add(row);
      row += 1;
    }
    index = row - 1;
  }

  let lineStart = 0;
  let paragraphBold = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const lineEnd = lineStart + line.length;
    const trimmed = line.trim();
    if (!trimmed) {
      paragraphBold = false;
    } else if (tableLines.has(index)) {
      scanTableRowBoldClosingUrls(formattingText, lineStart, lineEnd, offsets);
      paragraphBold = false;
    } else if (/^(?:#{1,3}\s+|[-*]\s+|\d+\.\s+|-{3,}$)/.test(trimmed)) {
      scanBoldClosingUrls(formattingText, lineStart, lineEnd, false, offsets);
      paragraphBold = false;
    } else {
      paragraphBold = scanBoldClosingUrls(formattingText, lineStart, lineEnd, paragraphBold, offsets);
    }
    lineStart = lineEnd + 1;
  }
  return offsets;
}

/**
 * Block grammar shared with `copy-ready-sections.ts`, which must find the same
 * fences and rules in the source that this renderer turns into `<pre>` and `<hr>`.
 * A fence is lifted out before the line parser runs; a rule is a trimmed line of
 * three or more `-` outside one.
 */
export const FENCED_CODE_BLOCK = /```(\w*)\n([\s\S]*?)\n```/g;
export const HORIZONTAL_RULE = /^-{3,}$/;

// Bounded memo cache — `renderMarkdown` is pure, so identical input always
// produces identical output. The chat scroller re-renders ~60×/s while a run
// streams (rAF-coalesced SSE), each pass re-parsing every assistant message's
// markdown; caching by source string makes repeat renders a Map lookup. Bounded
// at 200 entries (clear-on-overflow) so a long session can't leak unbounded.
const renderCache = new Map<string, string>();
const IMAGE_CACHE_KEY_PREFIX = "\0images\0";

export interface RenderMarkdownOptions {
  /** Emit `<img>` for `![alt](target)`; off by default so other surfaces keep showing the source text. */
  images?: boolean;
}

// `![alt](target "title")` on the escaped text. Alt may be empty; titles are dropped.
// Alt text stops at the next `[`, so an unclosed `![![![…` run fails each attempt fast;
// the `<…>` target is bounded so an unclosed `![a](<` run cannot backtrack quadratically.
const MARKDOWN_IMAGE =
  /!\[([^[\]]*)\]\((?:&lt;((?:(?!&gt;)[^\n]){1,2048})&gt;|((?:\\.|[^\s()\\])+))(?:\s+(?:&quot;(?:(?!&quot;).)*&quot;|&#39;(?:(?!&#39;).)*&#39;))?\)/g;

const MARKDOWN_LINK =
  /\[([^\]]+)\]\((?:&lt;((?:(?!&gt;).)+)&gt;|<([^<>]+)>|((?:\\.|[^\s()\\]|\((?:\\.|[^()\\])*\))+))(?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?\)/g;

// OpenAI models sometimes link a file as `sandbox:/abs/path`, the ChatGPT file
// convention. Only that shape — the pseudo-scheme directly before one leading
// slash — is read as the absolute path it names; `sandbox://host` and every
// other scheme still stay literal text.
export const SANDBOX_ABSOLUTE_FILE_LINK = /^sandbox:(?=\/(?!\/))/i;

// Browsers strip leading C0 controls and spaces from a URL and delete every tab
// and newline inside it, so ` javascript:` and `java\tscript:` both navigate to
// javascript:. A link target carrying any control character is never an anchor.
const URL_CONTROL_CHARACTER = /\p{Cc}/u;
const HTTP_URL = /^https?:\/\//i;
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:/i;
// A same-origin relative reference: a root path (not `//host`, and not `/\host`,
// which browsers also read as `//host`), a dot segment, a fragment, a query, or a
// path segment that starts with a letter, digit, `_`, or `%`.
const RELATIVE_URL_START = /^(?:\/(?![/\\])|[.#?]|[\p{L}\p{N}_%])/u;

export function replaceMarkdownLinks(
  text: string,
  replacer: (label: string, href: string, raw: string) => string,
): string {
  return text.replace(
    MARKDOWN_LINK,
    (
      raw,
      label: string,
      escapedAngleHref: string | undefined,
      angleHref: string | undefined,
      href: string | undefined,
    ) => replacer(label, (escapedAngleHref ?? angleHref ?? href ?? "").replace(SANDBOX_ABSOLUTE_FILE_LINK, ""), raw),
  );
}

export function renderMarkdown(raw: string, options: RenderMarkdownOptions = {}): string {
  const images = options.images === true;
  const cacheKey = images ? `${IMAGE_CACHE_KEY_PREFIX}${raw}` : raw;
  const hit = renderCache.get(cacheKey);
  if (hit !== undefined) return hit;

  const html = renderMarkdownUncached(raw, images);

  if (renderCache.size > 200) renderCache.clear();
  renderCache.set(cacheKey, html);
  return html;
}

function renderMarkdownUncached(raw: string, images: boolean): string {
  const escaped = escapeHtml(raw);
  const inline = (text: string) => renderInline(text, images);

  // Extract fenced code blocks before line-level parsing so `##`-in-code
  // doesn't get turned into a heading. We replace them with opaque
  // placeholders, run the line parser, then swap the placeholders back.
  const codeBlocks: string[] = [];
  const codeBlockTokens = new Set<string>();
  const codeBlockTokenPrefix = createOpaqueTokenPrefix(escaped, "CODE_BLOCK");
  const withoutCode = escaped.replace(FENCED_CODE_BLOCK, (_full, lang: string, body: string) => {
    const token = `${codeBlockTokenPrefix}${codeBlocks.length}\0`;
    const langAttr = /^[a-z0-9_-]{1,20}$/i.test(lang) ? ` class="language-${lang}"` : "";
    codeBlocks.push(`<pre><code${langAttr}>${body}</code></pre>`);
    codeBlockTokens.add(token);
    return token;
  });

  const lines = withoutCode.split("\n");
  const out: string[] = [];
  let paragraphBuf: string[] = [];
  let listKind: "ul" | "ol" | null = null;

  function flushParagraph() {
    if (paragraphBuf.length === 0) return;
    const joined = paragraphBuf.join(" ").trim();
    if (joined) out.push(`<p>${inline(joined)}</p>`);
    paragraphBuf = [];
  }
  function flushList() {
    if (!listKind) return;
    out.push(`</${listKind}>`);
    listKind = null;
  }

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    if (trimmed === "") {
      flushParagraph();
      flushList();
      continue;
    }

    const maybeTableDelimiter = lines[i + 1]?.trim() ?? "";
    if (isTableRow(trimmed) && isTableDelimiter(maybeTableDelimiter)) {
      flushParagraph();
      flushList();

      // One string with no whitespace between table tags: a text node inside
      // <table>/<tr> is invalid DOM and React warns when it rebuilds the tree.
      const headers = splitTableRow(trimmed);
      const rows: string[] = [];
      i += 2;
      for (; i < lines.length; i += 1) {
        const row = lines[i]?.trim() ?? "";
        if (!isTableRow(row)) break;
        rows.push(
          `<tr>${splitTableRow(row)
            .map((cell) => `<td>${inline(cell)}</td>`)
            .join("")}</tr>`,
        );
      }
      out.push(
        `${MARKDOWN_TABLE_SCROLL_OPEN}<table><thead><tr>${headers.map((cell) => `<th>${inline(cell)}</th>`).join("")}</tr></thead><tbody>${rows.join("")}</tbody></table></div>`,
      );
      i -= 1;
      continue;
    }

    if (HORIZONTAL_RULE.test(trimmed)) {
      flushParagraph();
      flushList();
      out.push("<hr>");
      continue;
    }

    // `>` is already escaped, so a quote marker reads `&gt;` here.
    if (/^&gt;/.test(trimmed)) {
      flushParagraph();
      flushList();
      const quoteLines: string[] = [];
      for (; i < lines.length; i += 1) {
        const quoteLine = /^&gt;\s?(.*)$/.exec(lines[i]?.trim() ?? "");
        if (!quoteLine) break;
        quoteLines.push(quoteLine[1] ?? "");
      }
      i -= 1;
      out.push(`<blockquote>${inline(quoteLines.join(" ").trim())}</blockquote>`);
      continue;
    }

    const heading = /^(#{1,3})\s+(.+)$/.exec(trimmed);
    if (heading) {
      flushParagraph();
      flushList();
      const level = heading[1]?.length ?? 1;
      out.push(`<h${level}>${inline(heading[2] ?? "")}</h${level}>`);
      continue;
    }

    const ulItem = /^[-*]\s+(.+)$/.exec(trimmed);
    if (ulItem) {
      flushParagraph();
      if (listKind !== "ul") {
        flushList();
        out.push("<ul>");
        listKind = "ul";
      }
      out.push(`<li>${inline(ulItem[1] ?? "")}</li>`);
      continue;
    }

    const olItem = /^(\d+)\.\s+(.+)$/.exec(trimmed);
    if (olItem) {
      flushParagraph();
      // Preserve the source ordinal: `start` on the list and `value` on every
      // item. The model often writes a paragraph between numbered items, which
      // splits one logical list into several <ol> blocks; carrying the absolute
      // number on each <li> keeps the numbering correct across that split and
      // never renumbers a second, genuinely separate list. Digits only (\d+),
      // so safe to interpolate after escapeHtml.
      const ordinal = olItem[1] ?? "";
      if (listKind !== "ol") {
        flushList();
        out.push(`<ol start="${ordinal}">`);
        listKind = "ol";
      }
      out.push(`<li value="${ordinal}">${inline(olItem[2] ?? "")}</li>`);
      continue;
    }

    // Code-block placeholder on its own line — flush paragraph/list so it
    // renders as a block.
    if (codeBlockTokens.has(trimmed)) {
      flushParagraph();
      flushList();
      out.push(trimmed);
      continue;
    }

    flushList();
    paragraphBuf.push(trimmed);
  }
  flushParagraph();
  flushList();

  // Swap code-block placeholders back in. Tokens are absent from the escaped
  // source, so user text and generated anchor attributes cannot collide.
  return restoreOpaqueTokens(out.join("\n"), codeBlockTokenPrefix, codeBlocks);
}

/**
 * The chat's table grammar: a header row over a delimiter row (three or more
 * dashes a cell), then rows while they hold a pipe. In-chat search projects
 * tables with these same three (`chat-search.ts`), so it counts what is drawn.
 */
export function isTableRow(line: string): boolean {
  return line.includes("|") && splitTableRow(line).length > 1;
}

export function isTableDelimiter(line: string): boolean {
  if (!isTableRow(line)) return false;
  return splitTableRow(line).every((cell) => /^:?-{3,}:?$/.test(cell.replace(/\s+/g, "")));
}

export function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderInlineFormatting(text: string): string {
  return text
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\*([^*]+)\*/g, "<em>$1</em>")
    .replace(/`([^`]+)`/g, "<code>$1</code>");
}

function createOpaqueTokenPrefix(text: string, namespace: string): string {
  let longestNulRun = 0;
  let currentNulRun = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 0) {
      currentNulRun += 1;
      longestNulRun = Math.max(longestNulRun, currentNulRun);
    } else {
      currentNulRun = 0;
    }
  }
  return `${"\0".repeat(longestNulRun + 1)}${namespace}:`;
}

function restoreOpaqueTokens(text: string, tokenPrefix: string, replacements: readonly string[]): string {
  const chunks: string[] = [];
  let cursor = 0;
  let searchFrom = 0;
  while (searchFrom < text.length) {
    const tokenStart = text.indexOf(tokenPrefix, searchFrom);
    if (tokenStart === -1) break;
    const indexStart = tokenStart + tokenPrefix.length;
    const tokenEnd = text.indexOf("\0", indexStart);
    const nestedTokenStart = text.indexOf(tokenPrefix, indexStart);
    // The prefix starts with NUL, so equality means an unterminated malformed
    // token ran directly into the next token. Resume at that valid candidate.
    if (nestedTokenStart !== -1 && (tokenEnd === -1 || nestedTokenStart <= tokenEnd)) {
      searchFrom = nestedTokenStart;
      continue;
    }
    if (tokenEnd === -1) break;

    const indexText = text.slice(indexStart, tokenEnd);
    const tokenIndex = /^\d+$/.test(indexText) ? Number(indexText) : Number.NaN;
    const isCanonicalIndex = Number.isSafeInteger(tokenIndex) && String(tokenIndex) === indexText;
    const replacement = isCanonicalIndex ? replacements[tokenIndex] : undefined;
    if (replacement !== undefined) {
      chunks.push(text.slice(cursor, tokenStart), replacement);
      cursor = tokenEnd + 1;
    }
    searchFrom = tokenEnd + 1;
  }
  chunks.push(text.slice(cursor));
  return chunks.join("");
}

function renderInline(text: string, images = false): string {
  // Links:
  //   - http(s) targets → external link, opens in a new tab.
  //   - relative / absolute file paths (the agent references workspace
  //     artifacts like `slides/slide-01/index.html` or its absolute container
  //     path) → emit a plain anchor so consumers can rewire it (the chat view
  //     opens it in-app via onFileClick; DesignMd preview shows an inert link).
  //   - anything else — a scheme (javascript:, data:, mailto:, …), a
  //     protocol-relative `//host`, or a target carrying a control character —
  //     → left as literal text to block smuggling.
  // Keep generated anchors behind collision-safe opaque tokens while running
  // the remaining Markdown transforms. Link labels still support inline
  // formatting, but hrefs and other generated attributes are never reparsed.
  const anchors: string[] = [];
  const tokenPrefix = createOpaqueTokenPrefix(text, "INLINE_LINK");
  const tokenFor = (index: number) => `${tokenPrefix}${index}\0`;
  // Images first, so the `[alt](target)` inside `![alt](target)` is never read as a link. A code
  // span quoting image syntax is set aside whole, so it stays the literal text it quotes.
  let out = images
    ? text
        .replace(/`([^`]+)`/g, (full, code: string) => {
          if (!code.includes("![")) return full;
          const token = tokenFor(anchors.length);
          anchors.push(`<code>${code}</code>`);
          return token;
        })
        .replace(MARKDOWN_IMAGE, (full, alt: string, angleSrc: string | undefined, src: string | undefined) => {
          const target = (angleSrc ?? src ?? "").replace(SANDBOX_ABSOLUTE_FILE_LINK, "");
          if (URL_CONTROL_CHARACTER.test(target)) return full;
          if (!HTTP_URL.test(target) && (URL_SCHEME.test(target) || !RELATIVE_URL_START.test(target))) return full;
          const token = tokenFor(anchors.length);
          anchors.push(`<img src="${target}" alt="${alt}">`);
          return token;
        })
    : text;
  // A label can hold an image token (`[![logo](a.png)](https://…)`); restore it inside the anchor.
  const renderLabel = (label: string) => restoreOpaqueTokens(renderInlineFormatting(label), tokenPrefix, anchors);
  out = replaceMarkdownLinks(out, (label, href, full) => {
    let anchor: string;
    if (URL_CONTROL_CHARACTER.test(href)) {
      return full;
    } else if (HTTP_URL.test(href)) {
      anchor = `<a href="${href}" target="_blank" rel="noreferrer noopener">${renderLabel(label)}</a>`;
    } else if (parseBrowserTabLink(href)) {
      // An agent's link to one of the person's browser tabs: exactly `browser-tab:<uuid>`, nothing else.
      anchor = `<a href="${BROWSER_TAB_LINK_SCHEME}${parseBrowserTabLink(href)}">${renderLabel(label)}</a>`;
    } else if (URL_SCHEME.test(href) || !RELATIVE_URL_START.test(href)) {
      return full;
    } else {
      anchor = `<a href="${href}">${renderLabel(label)}</a>`;
    }
    const token = tokenFor(anchors.length);
    anchors.push(anchor);
    return token;
  });
  out = renderInlineFormatting(out);
  return restoreOpaqueTokens(out, tokenPrefix, anchors);
}
