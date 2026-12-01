/**
 * Element-level hit detection for rich inline text editing.
 *
 * Today's text-node hit (`text-node-selector.ts`) resolves a single Text
 * node — fine when a user clicks a `<p>Plain text</p>`, but wrong when the
 * target is a heading like `<h1><span>Part A</span> <span>Part B</span></h1>`
 * where double-clicking either span would only edit that span's text.
 *
 * This module walks UP from the clicked text node, through any inline
 * wrappers (`span`, `strong`, `em`, …), until it hits an "editable container":
 * a block-level text host the user treats as one unit. The enclosing element
 * becomes the edit target; the whole of its `innerHTML` (with inlined colour
 * styles) is what the overlay shows.
 *
 * Falls through to null when the click has no suitable ancestor — the caller
 * falls back to the text-node path so simple cases stay simple.
 */

import { buildStructuralSelector } from "./element-selector";

/**
 * Tag allowlist — any of these is a "container" the editor treats as one unit.
 * Picked to cover the common rich-text hosts in generated artifacts:
 *   - headings h1..h6
 *   - paragraph / list item / blockquote / figcaption / label / caption
 *   - buttons, anchors — text inside these is edited as one label
 *   - summary (for <details>)
 *   - th/td — table cells edited as a unit
 *
 * Notably EXCLUDED: div / section / article / nav / header / footer. These
 * typically hold more than one text unit (often a whole page) and shouldn't
 * be swallowed into one edit. Text directly in a div falls through to the
 * text-node path.
 */
// Exported for tests so the allowlist can't silently drift between the
// implementation and the test fixtures. Any new container added here is
// immediately covered by the sibling test suite's parametrised walk tests.
export const EDITABLE_CONTAINER_TAGS = new Set([
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "p",
  "li",
  "blockquote",
  "figcaption",
  "label",
  "button",
  "a",
  "caption",
  "th",
  "td",
  "summary",
]);

/**
 * Inline wrappers we walk THROUGH on the way up to a container. Anything not
 * in this list stops the walk (e.g. hitting a `<div>` before a container tag
 * means no suitable container).
 */
// Kept in sync with the server sanitiser's ALLOWED_TAGS in
// worker-engine/src/lib/html-sanitize.ts — every tag we walk through here must
// also be accepted by the sanitiser or commit would 400 with "tag not allowed".
// `font` is excluded on purpose (not in sanitiser, would fail at commit; in
// practice almost never in modern AI-generated HTML).
// Exported for tests — same rationale as EDITABLE_CONTAINER_TAGS. Must stay
// in sync with the server sanitiser's ALLOWED_TAGS (see note above).
export const INLINE_WRAPPER_TAGS = new Set([
  "span",
  "strong",
  "em",
  "b",
  "i",
  "u",
  "mark",
  "small",
  "sub",
  "sup",
  "abbr",
  "cite",
  "code",
  "kbd",
  "samp",
  "time",
  "var",
]);

export interface EditableElementHit {
  /** Discriminator — lets consumers distinguish from the legacy text-node hit. */
  kind: "element";
  /** The editable container element (always one of EDITABLE_CONTAINER_TAGS). */
  element: Element;
  /** Rect in iframe-local coords. */
  rect: DOMRect;
  /** `element.innerHTML` captured at hit time — the source of truth for what
   *  the overlay displays and for rollback on commit failure. */
  innerHtml: string;
  /** Flat text content for drift detection (server compares against the
   *  current textContent of the resolved element). */
  textContent: string;
  /** Structural selector for the owning element — same scheme as the text
   *  node hit, so the server's disambiguation logic can treat both the same. */
  nodeId: string;
}

/**
 * Resolve the editable-container element under a click, or null if the click
 * doesn't land inside one. Returning null is a signal to the caller to try
 * the text-node path.
 */
export function getEditableElementFromClick(
  iframe: HTMLIFrameElement,
  clientX: number,
  clientY: number,
  zoom = 1,
): EditableElementHit | null {
  const doc = iframe.contentDocument;
  if (!doc) return null;

  const iframeRect = iframe.getBoundingClientRect();
  const x = (clientX - iframeRect.left) / zoom;
  const y = (clientY - iframeRect.top) / zoom;

  const start = doc.elementFromPoint(x, y);
  if (!start || start === doc.body || start === doc.documentElement) return null;

  // Skip obviously non-editable targets (script/style/noscript).
  const startTag = start.tagName.toLowerCase();
  if (startTag === "script" || startTag === "style" || startTag === "noscript") return null;

  const container = findEditableAncestor(start);
  if (!container) return null;

  return {
    kind: "element",
    element: container,
    rect: container.getBoundingClientRect(),
    innerHtml: container.innerHTML,
    textContent: container.textContent ?? "",
    nodeId: buildStructuralSelector(container),
  };
}

/**
 * Walk from `start` upward. Return the nearest ancestor whose tag is in
 * `EDITABLE_CONTAINER_TAGS`, if the walk only passes through inline wrappers
 * to get there. Return null if we hit a non-inline, non-container ancestor
 * first (typical case: text directly inside a `<div>` — falls back to the
 * text-node path).
 */
function findEditableAncestor(start: Element): Element | null {
  let current: Element | null = start;
  const body = start.ownerDocument?.body ?? null;

  // If the START is already a container, take it.
  if (EDITABLE_CONTAINER_TAGS.has(start.tagName.toLowerCase())) return start;

  while (current && current !== body) {
    const tag = current.tagName.toLowerCase();
    if (EDITABLE_CONTAINER_TAGS.has(tag)) return current;
    // If we hit a non-inline, non-container on the way up, stop — the text
    // lives in a generic div/section and shouldn't be swallowed into a big
    // edit.
    if (!INLINE_WRAPPER_TAGS.has(tag)) return null;
    current = current.parentElement;
  }
  return null;
}
