import { parseHTML } from "linkedom";

/**
 * A linkedom document wired up completely enough for React + Radix, and — the
 * part that matters — one that leaves the globals it sets in a state the NEXT
 * test file can survive.
 *
 * Every suite here rolls its own `setupDom`, and each assigns `document` and
 * `window` onto `globalThis`. Whichever ran last wins, so a suite that forgot
 * to carry `DocumentFragment` or `getComputedStyle` did not just fail itself —
 * it broke the next file that needed them. That is why files pass alone and
 * fail in a batch, and it is the shape of failure that keeps `src/components`
 * excluded from the CI test lane entirely.
 *
 * So this sets the whole set every time rather than the subset one caller
 * happens to need. Radix reaches for `DocumentFragment` (Select portals) and
 * `getComputedStyle` (presence/animation); React needs `IS_REACT_ACT_ENVIRONMENT`.
 */
export function setupLinkedomDocument(html = "<!doctype html><html><body><div id='root'></div></body></html>"): {
  document: Document;
  window: Window & typeof globalThis;
  container: HTMLElement;
} {
  const { document, window } = parseHTML(html);

  Object.assign(window, {
    requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0),
    cancelAnimationFrame: clearTimeout,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    // linkedom ships no CSSOM; Radix's presence layer reads these off a ref.
    getComputedStyle: () => ({ animationName: "none", transitionDuration: "0s", getPropertyValue: () => "" }),
  });

  // Radix Select does `new DocumentFragment()`, and linkedom's class refuses to
  // be constructed directly ("Illegal constructor") — a fragment there only
  // comes from the document. A constructor that returns one instead, keeping
  // linkedom's prototype so `instanceof` still answers correctly.
  function DocumentFragmentShim(this: unknown) {
    return document.createDocumentFragment();
  }
  DocumentFragmentShim.prototype = (window.DocumentFragment as { prototype: object }).prototype;

  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    // Radix narrows nodes with bare `instanceof` against these: Select reads
    // `HTMLFormElement` off a trigger's owner document to find the form it
    // submits into and touches `HTMLSelectElement` for its native fallback,
    // and focus-scope checks `HTMLInputElement`. An absent global is a
    // ReferenceError on mount, not a false branch, so the component throws
    // before a single assertion runs. linkedom defines all three; only
    // carrying them across was missing.
    HTMLFormElement: window.HTMLFormElement,
    HTMLInputElement: window.HTMLInputElement,
    HTMLSelectElement: window.HTMLSelectElement,
    Node: window.Node,
    DocumentFragment: DocumentFragmentShim,
    getComputedStyle: window.getComputedStyle,
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  const container = document.getElementById("root");
  if (!container) throw new Error("linkedom document has no #root");
  return { document: document as unknown as Document, window: window as Window & typeof globalThis, container };
}
