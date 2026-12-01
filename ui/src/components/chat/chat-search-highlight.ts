import {
  CHAT_SEARCH_BODY_DATA_ATTRIBUTE,
  CHAT_SEARCH_SKIP_DATA_ATTRIBUTE,
  type ChatSearchTextNode,
  CONVERSATION_ITEM_ID_DATA_ATTRIBUTE,
  chatSearchSpans,
  horizontalRevealOffset,
  joinChatSearchText,
} from "../../lib/chat-search";

/** The CSS Custom Highlight names styled by `::highlight()` in styles/mira.css. */
export const CHAT_SEARCH_MATCH_HIGHLIGHT = "chat-search-match";
export const CHAT_SEARCH_ACTIVE_HIGHLIGHT = "chat-search-active";

/** `NodeFilter.SHOW_TEXT`, spelled out because the linkedom test DOM has no `NodeFilter`. */
const SHOW_TEXT = 4;
/**
 * Text that is not counted: what a sighted reader never sees, chips drawn inside
 * a prompt, and avatar decoration (a mention pill's initials, the Mira `Avatar`
 * slot). It is never highlighted and never shifts the occurrence order.
 */
const UNCOUNTED_TEXT = `.sr-only, [aria-hidden="true"], [${CHAT_SEARCH_SKIP_DATA_ATTRIBUTE}], [data-slot="avatar"]`;
/** Elements whose start reads as a line break, as the message's source text has one there. */
const BLOCK = "p, li, pre, blockquote, h1, h2, h3, h4, h5, h6, td, th, tr, ul, ol, table, div";

/** Every mounted searched body with the id of the row it belongs to. */
export function mountedChatSearchBodies(root: ParentNode): Array<{ itemId: string; body: HTMLElement }> {
  const bodies: Array<{ itemId: string; body: HTMLElement }> = [];
  for (const body of root.querySelectorAll<HTMLElement>(`[${CHAT_SEARCH_BODY_DATA_ATTRIBUTE}]`)) {
    const itemId = body
      .closest(`[${CONVERSATION_ITEM_ID_DATA_ATTRIBUTE}]`)
      ?.getAttribute(CONVERSATION_ITEM_ID_DATA_ATTRIBUTE);
    if (itemId) bodies.push({ itemId, body });
  }
  return bodies;
}

/** Whether a `<br>` comes right before this text node: a line break inside one block. */
function followsLineBreak(node: Node): boolean {
  return node.previousSibling?.nodeName === "BR";
}

/** The counted text nodes inside one row's searched text, in reading order. */
function drawnTextNodes(body: HTMLElement): { nodes: Text[]; texts: ChatSearchTextNode[] } {
  const walker = body.ownerDocument.createTreeWalker(body, SHOW_TEXT);
  const nodes: Text[] = [];
  const texts: ChatSearchTextNode[] = [];
  let previousBlock: Element | null = null;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement;
    if (!parent || parent.closest(UNCOUNTED_TEXT)) continue;
    const block = parent.closest(BLOCK);
    nodes.push(node as Text);
    texts.push({ text: node.textContent ?? "", breakBefore: block !== previousBlock || followsLineBreak(node) });
    previousBlock = block;
  }
  return { nodes, texts };
}

/** One read of a drawn row's searched text: its counted nodes, and the text they join to. */
export interface ChatSearchBodyRead {
  nodes: Text[];
  texts: ChatSearchTextNode[];
  /** Exactly what the row's marks read: what the row is counted from once the reader has seen it. */
  text: string;
}

/** Reads a drawn row's searched text once, for both its count and its marks. */
export function readChatSearchBody(body: HTMLElement): ChatSearchBodyRead {
  const { nodes, texts } = drawnTextNodes(body);
  return { nodes, texts, text: joinChatSearchText(texts).joined };
}

/** The ranges of each match drawn inside one row's searched text, in reading order. */
export function chatSearchRanges({ nodes, texts }: ChatSearchBodyRead, pattern: RegExp): Range[] {
  const doc = nodes[0]?.ownerDocument;
  if (!doc) return [];
  return chatSearchSpans(texts, pattern).flatMap((span) => {
    const start = nodes[span.startNode];
    const end = nodes[span.endNode];
    if (!start || !end) return [];
    const range = doc.createRange();
    range.setStart(start, span.startOffset);
    range.setEnd(end, span.endOffset);
    return [range];
  });
}

/** `Node.ELEMENT_NODE`, spelled out like `SHOW_TEXT`: no DOM global is needed to read it. */
const ELEMENT_NODE = 1;

/**
 * Scrolls each horizontal scroll box between the match and the chat (a wide
 * table, a long code line) so the match is in view across as well as down.
 */
export function revealHorizontally(range: Range, scroller: HTMLElement): void {
  const start = range.startContainer;
  for (
    let element = start.nodeType === ELEMENT_NODE ? (start as Element) : start.parentElement;
    element && element !== scroller;
    element = element.parentElement
  ) {
    if (element.scrollWidth <= element.clientWidth) continue;
    const overflowX = getComputedStyle(element).overflowX;
    if (overflowX !== "auto" && overflowX !== "scroll") continue;
    element.scrollLeft += horizontalRevealOffset(element.getBoundingClientRect(), range.getBoundingClientRect());
  }
}

interface HighlightApi {
  highlights: Map<string, unknown>;
  Highlight: new (...ranges: Range[]) => unknown;
}

/**
 * The CSS Custom Highlight API marks text without touching the rows' DOM,
 * which React and the markdown renderer own. Browsers without it (iOS before
 * 17.2) still jump to and centre the match; they only miss the colour.
 */
function highlightApi(): HighlightApi | null {
  const css = (globalThis as { CSS?: { highlights?: Map<string, unknown> } }).CSS;
  const Highlight = (globalThis as { Highlight?: HighlightApi["Highlight"] }).Highlight;
  return css?.highlights && Highlight ? { highlights: css.highlights, Highlight } : null;
}

/**
 * The highlight registry is one per document, and several chats can be on
 * screen at once (split panes) or kept alive in hidden tabs. Each search owns
 * its own marks here; the two named highlights draw all of them, so one chat's
 * repaint or close never wipes another's.
 */
const marksByOwner = new Map<symbol, { matches: readonly Range[]; active: Range | null }>();

function drawAllMarks(): void {
  const api = highlightApi();
  if (!api) return;
  if (marksByOwner.size === 0) {
    api.highlights.delete(CHAT_SEARCH_MATCH_HIGHLIGHT);
    api.highlights.delete(CHAT_SEARCH_ACTIVE_HIGHLIGHT);
    return;
  }
  const marks = [...marksByOwner.values()];
  api.highlights.set(CHAT_SEARCH_MATCH_HIGHLIGHT, new api.Highlight(...marks.flatMap((mark) => mark.matches)));
  api.highlights.set(
    CHAT_SEARCH_ACTIVE_HIGHLIGHT,
    new api.Highlight(...marks.flatMap((mark) => (mark.active ? [mark.active] : []))),
  );
}

export function paintChatSearchHighlights(owner: symbol, matches: readonly Range[], active: Range | null): void {
  marksByOwner.set(owner, { matches, active });
  drawAllMarks();
}

export function clearChatSearchHighlights(owner: symbol): void {
  if (!marksByOwner.delete(owner)) return;
  drawAllMarks();
}
