/**
 * Tests for the pure, DOM-structural helpers in selection-wrap. The full
 * `applyColorToSelection` flow relies on `Range.extractContents` /
 * `Range.insertNode` which linkedom doesn't fully implement, so those cases
 * stay in manual browser testing. What we CAN pin here are the two helpers
 * that do the colour-stripping and enclosing-element lookup — the pieces
 * that produce the "unreal to recolour" bug when they get it wrong.
 */

import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import {
  applyInlineStyleToSelection,
  findEnclosingStyledElement,
  flattenColorPropsInSubtree,
  stripInlinePropFromDescendants,
} from "../selection-wrap";

// Ensure Node constants are available — selection-wrap uses numeric literals
// (nodeType === 3) but findEnclosingStyledElement still reads nodeType via
// the real integer, so no polyfill needed. This comment pins the dependency.

function parse(html: string): { root: Element; doc: Document } {
  // biome-ignore lint/suspicious/noExplicitAny: linkedom's Document ≈ DOM Document for our needs
  const { document } = parseHTML(`<!DOCTYPE html><html><body><div id="root">${html}</div></body></html>`) as any;
  const root = document.getElementById("root") as Element;
  return { root, doc: document as Document };
}

describe("flattenColorPropsInSubtree", () => {
  test("strips color from a <span>", () => {
    const { root } = parse(`<span style="color: red">A</span>`);
    flattenColorPropsInSubtree(root);
    const span = root.querySelector("span");
    // span had ONLY `color` — now it should be unwrapped entirely so the
    // DOM stays flat across repeated recolours.
    expect(span).toBeNull();
    expect(root.textContent).toBe("A");
  });

  test("strips color from a <strong> — root cause of 'unreal to recolor'", () => {
    const { root } = parse(`<strong style="color: red; font-weight: 700">A</strong>`);
    flattenColorPropsInSubtree(root);
    const strong = root.querySelector("strong") as HTMLElement;
    // Semantic tag KEEPS its tag (carries meaning) but loses `color`. The
    // `font-weight` survives because that's not a colour-conflict property.
    expect(strong).not.toBeNull();
    expect(strong.style.getPropertyValue("color") || "").toBe("");
    expect(strong.style.getPropertyValue("font-weight")).toBe("700");
  });

  test("strips -webkit-text-fill-color from any element", () => {
    const { root } = parse(`<em style="-webkit-text-fill-color: rgb(0,0,0); font-style: italic">A</em>`);
    flattenColorPropsInSubtree(root);
    const em = root.querySelector("em") as HTMLElement;
    expect(em.style.getPropertyValue("-webkit-text-fill-color") || "").toBe("");
    expect(em.style.getPropertyValue("font-style")).toBe("italic");
  });

  test("removes style attr entirely on semantic tags when every prop was a colour-conflict", () => {
    const { root } = parse(`<strong style="color: red">A</strong>`);
    flattenColorPropsInSubtree(root);
    const strong = root.querySelector("strong") as HTMLElement;
    // Semantic tag survives; empty style attribute removed so the DOM stays
    // tidy across repeated recolours.
    expect(strong).not.toBeNull();
    expect(strong.hasAttribute("style")).toBe(false);
  });

  test("unwraps spans whose style became empty", () => {
    const { root } = parse(`<span style="color: red">HELLO</span>`);
    flattenColorPropsInSubtree(root);
    // Span disappears, text remains.
    expect(root.querySelector("span")).toBeNull();
    expect(root.textContent).toBe("HELLO");
  });

  test("keeps unrelated styles on spans and still unwraps if colour was the only thing", () => {
    const { root } = parse(`<span style="color: red; font-weight: 700">HELLO</span>`);
    flattenColorPropsInSubtree(root);
    const span = root.querySelector("span") as HTMLElement;
    expect(span).not.toBeNull();
    expect(span.style.getPropertyValue("color") || "").toBe("");
    expect(span.style.getPropertyValue("font-weight")).toBe("700");
  });

  test("strips gradient quartet (background / background-clip / -webkit-background-clip)", () => {
    const { root } = parse(
      `<span style="background: linear-gradient(90deg, red, blue); background-clip: text; -webkit-background-clip: text; -webkit-text-fill-color: transparent; color: transparent">G</span>`,
    );
    flattenColorPropsInSubtree(root);
    // All five gradient-family properties stripped; span unwrapped.
    expect(root.querySelector("span")).toBeNull();
  });

  test("recursively strips colour from nested <span><strong> — new-wrap colour wins", () => {
    const { root } = parse(`<span style="color: red"><strong style="color: blue">HELLO</strong></span>`);
    flattenColorPropsInSubtree(root);
    // Outer span: only colour → unwrapped.
    expect(root.querySelector("span")).toBeNull();
    // Inner strong: colour-only → tag kept, style attr gone.
    const strong = root.querySelector("strong") as HTMLElement;
    expect(strong).not.toBeNull();
    expect(strong.hasAttribute("style")).toBe(false);
  });
});

describe("findEnclosingStyledElement", () => {
  test("matches an enclosing <span>", () => {
    const { root } = parse(`<span style="color: red">HELLO</span>`);
    const span = root.querySelector("span") as Element;
    const text = span.firstChild as Node;
    const result = findEnclosingStyledElement({ commonAncestorContainer: text }, root as HTMLElement);
    expect(result).toBe(span);
  });

  test("matches an enclosing <strong> — would have missed before the widening", () => {
    const { root } = parse(`<strong style="color: red">HELLO</strong>`);
    const strong = root.querySelector("strong") as Element;
    const text = strong.firstChild as Node;
    const result = findEnclosingStyledElement({ commonAncestorContainer: text }, root as HTMLElement);
    expect(result).toBe(strong);
  });

  test("walks through an inner unstyled <strong> up to an outer styled <span>", () => {
    const { root } = parse(`<span style="color: red"><strong>HELLO</strong></span>`);
    const strong = root.querySelector("strong") as Element;
    const text = strong.firstChild as Node;
    const result = findEnclosingStyledElement({ commonAncestorContainer: text }, root as HTMLElement);
    // Inner strong has no style — walk continues to outer span which has one.
    expect(result?.tagName.toLowerCase()).toBe("span");
  });

  test("returns null when no styled ancestor exists below overlayRoot", () => {
    const { root } = parse(`<strong>HELLO</strong>`);
    const strong = root.querySelector("strong") as Element;
    const text = strong.firstChild as Node;
    const result = findEnclosingStyledElement({ commonAncestorContainer: text }, root as HTMLElement);
    expect(result).toBeNull();
  });

  test("stops at overlayRoot — does not return an ancestor outside the editor", () => {
    const { root, doc } = parse(`<span style="color: red">A</span>`);
    // Wrap a STYLED ancestor above root — simulates the app chrome having
    // inline style — and pass a DESCENDANT text node with root as overlay.
    const outer = doc.createElement("div");
    outer.setAttribute("style", "color: green");
    outer.appendChild(root);
    const text = root.querySelector("span")?.firstChild as Node;
    const result = findEnclosingStyledElement({ commonAncestorContainer: text }, root as HTMLElement);
    // Inner span is the match — the outer styled div is outside overlayRoot.
    expect(result?.tagName.toLowerCase()).toBe("span");
  });
});

describe("stripInlinePropFromDescendants", () => {
  // Pins the fix for "fonts / font-size not applied". Without stripping,
  // inlineColorStyles leaves font-weight on every descendant, CSS specificity
  // makes those inner values win over the overlay root, and user weight
  // changes visibly do nothing.
  test("removes inline font-weight from all descendants", () => {
    const { root } = parse(`<span style="font-weight: 700">A</span><strong style="font-weight: 700">B</strong>`);
    stripInlinePropFromDescendants(root, "font-weight");
    const spans = root.querySelectorAll("[style]");
    // Both had font-weight as their ONLY inline prop → style attribute cleared.
    expect(spans.length).toBe(0);
  });

  test("leaves orthogonal inline styles untouched", () => {
    const { root } = parse(
      `<span style="font-weight: 700; color: red">A</span><strong style="font-weight: 700; font-style: italic">B</strong>`,
    );
    stripInlinePropFromDescendants(root, "font-weight");
    const span = root.querySelector("span") as HTMLElement;
    const strong = root.querySelector("strong") as HTMLElement;
    // font-weight gone, siblings preserved.
    expect(span.style.getPropertyValue("font-weight") || "").toBe("");
    expect(span.style.getPropertyValue("color")).toBe("red");
    expect(strong.style.getPropertyValue("font-weight") || "").toBe("");
    expect(strong.style.getPropertyValue("font-style")).toBe("italic");
  });

  test("skips elements that don't carry the prop inline", () => {
    const { root } = parse(`<span style="color: red">A</span><em>B</em>`);
    stripInlinePropFromDescendants(root, "font-weight");
    const span = root.querySelector("span") as HTMLElement;
    const em = root.querySelector("em") as HTMLElement;
    expect(span.getAttribute("style")).toBe("color: red"); // untouched
    expect(em.hasAttribute("style")).toBe(false);
  });

  test("strips font-size similarly (used by the stepper)", () => {
    const { root } = parse(`<span style="font-size: 24px; color: red">A</span>`);
    stripInlinePropFromDescendants(root, "font-size");
    const span = root.querySelector("span") as HTMLElement;
    expect(span.style.getPropertyValue("font-size") || "").toBe("");
    expect(span.style.getPropertyValue("color")).toBe("red");
  });

  test("removes empty style attribute entirely when the prop was the only declaration", () => {
    const { root } = parse(`<strong style="font-family: Inter">A</strong>`);
    stripInlinePropFromDescendants(root, "font-family");
    const strong = root.querySelector("strong") as HTMLElement;
    expect(strong.hasAttribute("style")).toBe(false);
  });
});

describe("applyInlineStyleToSelection (shape only — Range behaviour is browser-only)", () => {
  // linkedom's Range doesn't implement extractContents/insertNode well enough
  // to exercise the full wrap flow, so the integration assertion lives in
  // manual browser testing. What we CAN pin here is that the export exists
  // and is a function — a cheap regression guard against future refactors
  // removing the symbol (TypographyToolbar → InlineEditor relies on it
  // for per-range font size / family).
  test("is exported as a function", () => {
    expect(typeof applyInlineStyleToSelection).toBe("function");
  });
});

describe("cross-frame safety — selection lookup uses element.ownerDocument.defaultView", () => {
  // Pins the fix that made Option A (edit-on-real-iframe-element) reliable:
  // previously `window.getSelection()` was read off the parent frame, which
  // returns an empty selection for an iframe-owned element. The helpers now
  // read the element's OWN defaultView — callable from the parent frame but
  // returning the iframe's selection. Degrades gracefully when the view is
  // absent (torn-down iframe, cross-origin barrier) by returning false.
  test("applyInlineStyleToSelection returns false when defaultView has no selection (degraded iframe)", () => {
    const { root } = parse(`<span>A</span>`);
    const el = root as HTMLElement;
    // linkedom's Document doesn't wire defaultView.getSelection, so the
    // helper's own lookup sees `sel === null` and bails without throwing.
    expect(applyInlineStyleToSelection(el, "font-size", "24px")).toBe(false);
  });
});
