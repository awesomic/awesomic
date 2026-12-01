/**
 * Text-node-level hit testing for inline text editing.
 *
 * Given a click inside the preview iframe, returns the specific Text node
 * under the cursor together with its index among the host element's Text
 * children — the server needs that index to disambiguate between multiple
 * text nodes inside one element (e.g. `<h1>Hi <strong>friend</strong> again</h1>`
 * has two Text children, "Hi " and " again").
 */

import { buildStructuralSelector } from "./element-selector";

export interface TextNodeHit {
  /** Discriminator — distinguishes from the richer element hit. */
  kind: "textNode";
  /** The element that owns the text node. */
  element: Element;
  /** The actual DOM Text node under the click. */
  textNode: Text;
  /** Index of textNode among element.childNodes filtered to Text nodes. */
  textNodeIndex: number;
  /** The text node's bounding rect in iframe coords (already divided by zoom upstream). */
  rect: DOMRect;
  /** Current textNode.nodeValue — callers use this as `old_text` for drift detection. */
  oldText: string;
  /** Structural selector for the owning element (no text suffix). */
  nodeId: string;
}

/**
 * Find the deepest Text node whose bounding rect contains the click point.
 * Walks Text children of the clicked element; if the direct element has no
 * Text children (e.g. click landed on a pure-container), returns null.
 */
export function getTextNodeFromClick(
  iframe: HTMLIFrameElement,
  clientX: number,
  clientY: number,
  zoom = 1,
): TextNodeHit | null {
  const doc = iframe.contentDocument;
  if (!doc) return null;

  const iframeRect = iframe.getBoundingClientRect();
  const x = (clientX - iframeRect.left) / zoom;
  const y = (clientY - iframeRect.top) / zoom;

  // Use caretPositionFromPoint / caretRangeFromPoint to land directly on a text node
  // when the browser supports it — avoids element-level guessing.
  const caretNode = getCaretTextNode(doc, x, y);
  const textNode = caretNode ?? findTextNodeUnderPoint(doc, x, y);
  if (!textNode) return null;

  const element = textNode.parentElement;
  if (!element) return null;

  // Skip non-editable content — scripts/styles etc.
  const tag = element.tagName.toLowerCase();
  if (tag === "script" || tag === "style" || tag === "noscript") return null;

  const textChildren = Array.from(element.childNodes).filter((n): n is Text => n.nodeType === Node.TEXT_NODE);
  const textNodeIndex = textChildren.indexOf(textNode);
  if (textNodeIndex < 0) return null;

  const range = doc.createRange();
  range.selectNode(textNode);
  const rect = range.getBoundingClientRect();

  return {
    kind: "textNode",
    element,
    textNode,
    textNodeIndex,
    rect,
    oldText: textNode.nodeValue ?? "",
    nodeId: buildStructuralSelector(element),
  };
}

/**
 * Prefer the standard caret-position APIs (Firefox / Safari / Chromium all
 * support at least one). Falls back to null if neither is available.
 */
function getCaretTextNode(doc: Document, x: number, y: number): Text | null {
  // Chrome / Edge / Safari (new)
  const caretPosFn = (
    doc as Document & {
      caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node } | null;
    }
  ).caretPositionFromPoint;
  if (typeof caretPosFn === "function") {
    const pos = caretPosFn.call(doc, x, y);
    if (pos && pos.offsetNode.nodeType === Node.TEXT_NODE) return pos.offsetNode as Text;
  }
  // WebKit legacy / Blink
  const caretRangeFn = (
    doc as Document & {
      caretRangeFromPoint?: (x: number, y: number) => Range | null;
    }
  ).caretRangeFromPoint;
  if (typeof caretRangeFn === "function") {
    const range = caretRangeFn.call(doc, x, y);
    if (range && range.startContainer.nodeType === Node.TEXT_NODE) {
      return range.startContainer as Text;
    }
  }
  return null;
}

/**
 * Fallback path: elementFromPoint → walk text children → pick the one whose
 * rect contains (x, y). Used when caret APIs aren't available.
 */
function findTextNodeUnderPoint(doc: Document, x: number, y: number): Text | null {
  const el = doc.elementFromPoint(x, y);
  if (!el) return null;
  const range = doc.createRange();
  for (const node of el.childNodes) {
    if (node.nodeType !== Node.TEXT_NODE) continue;
    const text = node as Text;
    if (!(text.nodeValue ?? "").trim()) continue;
    range.selectNode(text);
    const rects = Array.from(range.getClientRects());
    if (rects.some((r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom)) {
      return text;
    }
  }
  // No direct-child hit — return the first non-empty text child as a best effort.
  for (const node of el.childNodes) {
    if (node.nodeType === Node.TEXT_NODE && (node.nodeValue ?? "").trim()) {
      return node as Text;
    }
  }
  return null;
}
