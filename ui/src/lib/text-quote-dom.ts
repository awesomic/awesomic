/**
 * Maps DOM boundary points inside a rendered document to offsets in its plain
 * text and back. The plain text is `root.textContent`: every Text node under
 * `root` in document order, which is what `text-quote-anchor.ts` quotes from.
 */

import type { TextOffsets } from "./text-quote-anchor";

/** A DOM range's two boundary points; a `Range` and a `StaticRange` both are one. */
interface DomBoundaries {
  startContainer: Node;
  startOffset: number;
  endContainer: Node;
  endOffset: number;
}

const TEXT_NODE = 3;
const CDATA_SECTION_NODE = 4;

function isText(node: Node): node is CharacterData {
  return node.nodeType === TEXT_NODE || node.nodeType === CDATA_SECTION_NODE;
}

/**
 * The text offsets of the part of a range inside `root`: an end that runs past
 * `root` (a drag that starts above the document or ends below it) stops at its
 * edge. Null when the range misses `root` altogether.
 */
export function rangeToTextOffsets(root: Node, range: DomBoundaries): TextOffsets | null {
  const startSide = boundarySide(root, range.startContainer, range.startOffset);
  const endSide = boundarySide(root, range.endContainer, range.endOffset);
  if (startSide === "after" || endSide === "before") return null;
  const start = startSide === "before" ? 0 : boundaryToTextOffset(root, range.startContainer, range.startOffset);
  const end = endSide === "after" ? textLength(root) : boundaryToTextOffset(root, range.endContainer, range.endOffset);
  if (start === null || end === null) return null;
  return start <= end ? { start, end } : { start: end, end: start };
}

const DOCUMENT_POSITION_PRECEDING = 2;
const DOCUMENT_POSITION_CONTAINS = 8;

/** Whether a boundary point lies before `root`, inside it, or after it. */
function boundarySide(root: Node, container: Node, offset: number): "before" | "inside" | "after" {
  if (root === container || root.contains(container)) return "inside";
  const position = root.compareDocumentPosition(container);
  if (position & DOCUMENT_POSITION_CONTAINS) {
    // An ancestor of root: the point is before root up to the child that holds it.
    const children = Array.from(container.childNodes);
    const holder = children.findIndex((child) => child === root || child.contains(root));
    return offset <= holder ? "before" : "after";
  }
  return position & DOCUMENT_POSITION_PRECEDING ? "before" : "after";
}

function textLength(root: Node): number {
  let length = 0;
  for (const text of textNodes(root)) length += text.data.length;
  return length;
}

/**
 * The boundary points for text offsets inside `root`, or null when `root` holds
 * no text or the offsets run past it. The start sits at the beginning of the
 * text node it opens and the end at the close of the one it ends in, so a range
 * never begins or ends on an empty stretch between nodes.
 */
export function textOffsetsToBoundaries(root: Node, start: number, end: number): DomBoundaries | null {
  if (start < 0 || end < start) return null;
  let acc = 0;
  let startPoint: { node: Node; offset: number } | null = null;
  let lastText: CharacterData | null = null;
  for (const text of textNodes(root)) {
    const length = text.data.length;
    if (!startPoint && start < acc + length) startPoint = { node: text, offset: start - acc };
    if (startPoint && end <= acc + length) {
      return {
        startContainer: startPoint.node,
        startOffset: startPoint.offset,
        endContainer: text,
        endOffset: end - acc,
      };
    }
    acc += length;
    lastText = text;
  }
  // A collapsed range at the very end of the text.
  if (!startPoint && lastText && start === acc && end === acc) {
    const offset = lastText.data.length;
    return { startContainer: lastText, startOffset: offset, endContainer: lastText, endOffset: offset };
  }
  return null;
}

/** A live DOM range over the given boundaries. */
export function boundariesToRange(ownerDocument: Document, boundaries: DomBoundaries): Range {
  const range = ownerDocument.createRange();
  range.setStart(boundaries.startContainer, boundaries.startOffset);
  range.setEnd(boundaries.endContainer, boundaries.endOffset);
  return range;
}

function boundaryToTextOffset(root: Node, container: Node, offset: number): number | null {
  let acc = 0;
  let found: number | null = null;
  const visit = (node: Node): boolean => {
    if (isText(node)) {
      if (node === container) {
        found = acc + Math.min(offset, node.data.length);
        return true;
      }
      acc += node.data.length;
      return false;
    }
    const children = node.childNodes;
    for (let i = 0; i < children.length; i += 1) {
      if (node === container && i === offset) {
        found = acc;
        return true;
      }
      const child = children[i];
      if (child && visit(child)) return true;
    }
    if (node === container) {
      found = acc;
      return true;
    }
    return false;
  };
  visit(root);
  return found;
}

function* textNodes(node: Node): Generator<CharacterData> {
  if (isText(node)) {
    yield node;
    return;
  }
  const children = node.childNodes;
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    if (child) yield* textNodes(child);
  }
}
