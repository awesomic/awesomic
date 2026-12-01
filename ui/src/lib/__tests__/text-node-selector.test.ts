/**
 * Tests for getTextNodeFromClick — validates the text-node indexing math
 * (the server uses `text_node_index` to disambiguate between sibling text
 * nodes inside one element, so this is a load-bearing invariant).
 *
 * We fake just enough browser surface: a linkedom document, a minimal
 * "iframe" wrapper with contentDocument + getBoundingClientRect, and stubbed
 * rect-returning range methods. Happy-dom would be overkill.
 */

import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

(globalThis as unknown as { Node: { TEXT_NODE: number; ELEMENT_NODE: number } }).Node = {
  TEXT_NODE: 3,
  ELEMENT_NODE: 1,
};

const { getTextNodeFromClick } = await import("../text-node-selector");

function mkIframe(html: string, iframeRect = { left: 0, top: 0, width: 1000, height: 800 }) {
  const { document } = parseHTML(html);
  // Track synthetic rects per text node so tests can steer hit-testing.
  const nodeRects = new WeakMap<object, { left: number; top: number; right: number; bottom: number }>();

  // Polyfill DocumentFragment.getBoundingClientRect / getClientRects on Range.
  // linkedom doesn't implement layout; we intercept when our code calls them.
  const doc = document as unknown as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node } | null;
    createRange(): Range;
    elementFromPoint(x: number, y: number): Element | null;
  };

  // Pick the text node whose rect contains the point; used by both
  // caretPositionFromPoint and findTextNodeUnderPoint.
  function pickTextNodeAt(x: number, y: number): Text | null {
    const walk = (node: Node): Text | null => {
      for (const child of Array.from(node.childNodes)) {
        if (child.nodeType === 3) {
          const rect = nodeRects.get(child);
          if (rect && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
            return child as unknown as Text;
          }
        } else {
          const hit = walk(child);
          if (hit) return hit;
        }
      }
      return null;
    };
    return walk(document as unknown as Node);
  }

  doc.caretPositionFromPoint = (x: number, y: number) => {
    const t = pickTextNodeAt(x, y);
    return t ? { offsetNode: t as unknown as Node } : null;
  };
  // Source expects elementFromPoint fallback to return the parent. We only
  // use it in the fallback path; for these tests we rely on the caret API.
  doc.elementFromPoint = () => null;

  const origCreateRange = doc.createRange.bind(doc);
  doc.createRange = () => {
    const r = origCreateRange();
    // selectNode stores the node so getBoundingClientRect can look up its rect.
    let stored: Node | null = null;
    const origSelectNode = r.selectNode.bind(r);
    r.selectNode = (n: Node) => {
      stored = n;
      origSelectNode(n);
    };
    r.getBoundingClientRect = () => {
      if (stored && stored.nodeType === 3) {
        const rect = nodeRects.get(stored);
        if (rect) {
          return {
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
            width: rect.right - rect.left,
            height: rect.bottom - rect.top,
            x: rect.left,
            y: rect.top,
            toJSON: () => ({}),
          } as DOMRect;
        }
      }
      return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    };
    return r;
  };

  const iframe = {
    contentDocument: doc,
    getBoundingClientRect: () => iframeRect as DOMRect,
  } as unknown as HTMLIFrameElement;

  return {
    iframe,
    doc,
    setTextNodeRect: (node: Node, rect: { left: number; top: number; right: number; bottom: number }) => {
      nodeRects.set(node, rect);
    },
  };
}

describe("getTextNodeFromClick", () => {
  test("single-text-node element returns textNodeIndex 0", () => {
    const { iframe, doc, setTextNodeRect } = mkIframe(`<html><body><h1 id="t">Hello</h1></body></html>`);
    const h1 = doc.querySelector("#t") as unknown as HTMLElement;
    const textNode = h1.firstChild as unknown as Node;
    setTextNodeRect(textNode, { left: 10, top: 20, right: 200, bottom: 60 });

    const hit = getTextNodeFromClick(iframe, 50, 40);
    expect(hit).not.toBeNull();
    expect(hit?.textNodeIndex).toBe(0);
    expect(hit?.oldText).toBe("Hello");
    expect(hit?.nodeId).toContain("h1#t");
  });

  test("mixed content: clicking 'Hi ' before <strong> returns text index 0", () => {
    const html = `<html><body><h1 id="t">Hi <strong>friend</strong> again</h1></body></html>`;
    const { iframe, doc, setTextNodeRect } = mkIframe(html);
    const h1 = doc.querySelector("#t") as unknown as HTMLElement;
    const firstText = h1.childNodes[0] as unknown as Node; // "Hi "
    const lastText = h1.childNodes[2] as unknown as Node; // " again"
    setTextNodeRect(firstText, { left: 10, top: 20, right: 40, bottom: 60 });
    setTextNodeRect(lastText, { left: 120, top: 20, right: 200, bottom: 60 });

    const hit = getTextNodeFromClick(iframe, 20, 40);
    expect(hit?.textNodeIndex).toBe(0);
    expect(hit?.oldText).toBe("Hi ");
  });

  test("mixed content: clicking ' again' after <strong> returns text index 1", () => {
    const html = `<html><body><h1 id="t">Hi <strong>friend</strong> again</h1></body></html>`;
    const { iframe, doc, setTextNodeRect } = mkIframe(html);
    const h1 = doc.querySelector("#t") as unknown as HTMLElement;
    const firstText = h1.childNodes[0] as unknown as Node;
    const lastText = h1.childNodes[2] as unknown as Node;
    setTextNodeRect(firstText, { left: 10, top: 20, right: 40, bottom: 60 });
    setTextNodeRect(lastText, { left: 120, top: 20, right: 200, bottom: 60 });

    const hit = getTextNodeFromClick(iframe, 160, 40);
    // textNodeIndex counts Text children only, so index 1 = " again" (skipping <strong>)
    expect(hit?.textNodeIndex).toBe(1);
    expect(hit?.oldText).toBe(" again");
  });

  test("null when iframe has no contentDocument", () => {
    const iframe = {
      contentDocument: null,
      getBoundingClientRect: () => ({ left: 0, top: 0 }) as DOMRect,
    } as unknown as HTMLIFrameElement;
    expect(getTextNodeFromClick(iframe, 0, 0)).toBeNull();
  });

  test("zoom correction: dividing clientXY by zoom maps back to iframe coords", () => {
    const { iframe, doc, setTextNodeRect } = mkIframe(`<html><body><p id="p">Text</p></body></html>`);
    const p = doc.querySelector("#p") as unknown as HTMLElement;
    setTextNodeRect(p.firstChild as unknown as Node, { left: 10, top: 10, right: 100, bottom: 30 });
    // At zoom=2, screen-space (20, 40) should translate to iframe-space (10, 20) which is inside the rect.
    const hit = getTextNodeFromClick(iframe, 20, 40, 2);
    expect(hit).not.toBeNull();
    expect(hit?.oldText).toBe("Text");
  });

  test("preserves leading/trailing whitespace in oldText (not trimmed)", () => {
    const html = `<html><body><h1 id="t">   padded   </h1></body></html>`;
    const { iframe, doc, setTextNodeRect } = mkIframe(html);
    const h1 = doc.querySelector("#t") as unknown as HTMLElement;
    setTextNodeRect(h1.firstChild as unknown as Node, { left: 0, top: 0, right: 100, bottom: 20 });
    const hit = getTextNodeFromClick(iframe, 50, 10);
    expect(hit?.oldText).toBe("   padded   ");
  });
});
