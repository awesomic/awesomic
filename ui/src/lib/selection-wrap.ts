/**
 * Apply a solid colour to the user's current text selection, FULLY
 * overriding any existing colour or gradient within the selection.
 *
 * Why not `execCommand("foreColor")`?  The browser's built-in foreColor
 * wraps the selection in an outer `<span style="color: X">`, but any inner
 * spans that already set `color`, `-webkit-text-fill-color`, or the
 * gradient-text trio keep their visual because CSS specificity makes a
 * property set on the inner element win against the outer. Users reported:
 * "select a multi-coloured heading, pick one colour → only uncoloured
 * pieces change". Classic word-processor behaviour (Word, Google Docs) is
 * a flat override: selection + colour = everything painted that colour.
 *
 * Implementation: take the range contents out via `Range.extractContents`
 * (which auto-splits any straddling span at the range boundaries — the
 * outside portions stay in the DOM with their original style, only the
 * inside comes out in the fragment). Walk the fragment and remove the
 * five colour-conflict properties from every descendant span; unwrap any
 * span that becomes style-less. Wrap the cleaned fragment in one fresh
 * `<span style="color: …">` and insert back at the range position. Runs
 * `normalize()` to merge adjacent text nodes that appear from unwrapping.
 *
 * Orthogonal inline styles (font-size, font-weight, font-style,
 * text-decoration, font-family, letter-spacing, …) survive untouched —
 * only the five colour-specific properties get stripped, so the recolour
 * doesn't lose the user's other typography work.
 *
 * Fast path: when the selection exactly matches an existing enclosing
 * styled span, we mutate its style in place instead of extract+wrap.
 * Keeps recolour-the-same-word operations (slider drag, stepper spam)
 * from nesting deeper every click.
 *
 * Post-wrap cleanup: `extractContents` can leave empty styled ancestors
 * at the boundary if the extracted range reached the start/end of a span.
 * We unwrap those so the DOM stays flat instead of `<span red><span new>X
 * </span></span>` piling up.
 *
 * Returns false when:
 *   - The selection is collapsed (caret only — nothing to wrap)
 *   - The selection's commonAncestor isn't inside `overlayRoot`
 */

/** Properties that would defeat an outer `color` via CSS cascade or mask
 *  glyphs entirely (gradient-text). Stripped from every descendant span
 *  inside the selection so the new colour visibly wins. */
const COLOR_CONFLICT_PROPS = [
  "color",
  "-webkit-text-fill-color",
  "background",
  "background-clip",
  "-webkit-background-clip",
] as const;

export function applyColorToSelection(overlayRoot: HTMLElement, color: string): boolean {
  // Read selection from the overlayRoot's OWN window — critical for cross-frame
  // editing (Option A: contenteditable on the real iframe element). The parent
  // frame's `window.getSelection()` returns the parent's selection, not the
  // iframe's, so applying to a selection made inside an iframe-owned element
  // would always miss. Falls back to the parent window for same-frame callers
  // (tests, legacy paths).
  const win = overlayRoot.ownerDocument?.defaultView ?? (typeof window !== "undefined" ? window : null);
  // `getSelection` can be absent on non-browser DOM impls (linkedom in tests,
  // degraded iframes mid-unload). Guard the method existence separately from
  // the window existence so we bail cleanly instead of throwing.
  const sel = typeof win?.getSelection === "function" ? win.getSelection() : null;
  if (!sel || sel.rangeCount === 0) return false;

  const range = sel.getRangeAt(0);
  if (range.collapsed) return false;

  const ancestor = range.commonAncestorContainer;
  if (!overlayRoot.contains(ancestor) && ancestor !== overlayRoot) return false;

  const doc = overlayRoot.ownerDocument;
  if (!doc) return false;

  // Fast path: range exactly covers an enclosing styled element we own.
  // Matches any inline element with a `style` attr — span, strong, em, u, b,
  // i, mark, code, … — not just span. Historically span-only, which made
  // "recolor exactly this <strong>" always fall to the slow path AND leave
  // the strong's inline colour in place, so the new wrap's colour lost to
  // CSS specificity. The fix pairs with the widened flatten below: any inner
  // element carrying a colour-conflict prop gets it stripped.
  const enclosing = findEnclosingStyledElement(range, overlayRoot);
  if (enclosing && range.toString() === (enclosing.textContent ?? "")) {
    setElementColor(enclosing as HTMLElement, color);
    flattenColorPropsInSubtree(enclosing);
    return true;
  }

  // Slow path: extract, flatten, wrap, reinsert, clean up.
  const fragment = range.extractContents();
  flattenColorPropsInSubtree(fragment);

  const wrap = doc.createElement("span");
  // Set BOTH `color` and `-webkit-text-fill-color`. Gradient text uses
  // `-webkit-text-fill-color: transparent` on an ancestor so the gradient
  // shows through the glyph. CSS: `-webkit-text-fill-color` wins over
  // `color` for glyph fill. If we only wrote `color: X`, an ancestor (the
  // gradient span, or the element itself when `applyGradientToAll` painted
  // the container) would keep its transparent fill cascading into the wrap
  // and the new colour would be invisible. Writing both reclaims the glyph
  // fill unconditionally.
  wrap.setAttribute("style", `color: ${color}; -webkit-text-fill-color: ${color}`);
  wrap.appendChild(fragment);
  range.insertNode(wrap);

  // If `extractContents` left us wrapped inside empty styled ancestors
  // (happens when the range reached a span's start or end boundary), flatten
  // those so we don't accumulate wrapper layers across successive recolours.
  unwrapEmptyStyledAncestors(wrap, overlayRoot);

  // Merge adjacent text nodes the unwrapping created — keeps the DOM tidy
  // and prevents cursor-position quirks on subsequent edits.
  if (wrap.parentNode) (wrap.parentNode as Element).normalize?.();

  // Re-select the wrapped content so a rapid re-colour hits the fast path.
  const newRange = doc.createRange();
  newRange.selectNodeContents(wrap);
  sel.removeAllRanges();
  sel.addRange(newRange);

  return true;
}

function setElementColor(el: HTMLElement, color: string): void {
  for (const prop of COLOR_CONFLICT_PROPS) el.style.removeProperty(prop);
  el.style.setProperty("color", color);
  // Same reasoning as the slow-path wrap: a transparent `-webkit-text-fill-color`
  // on an ANCESTOR masks this element's `color`. Writing it here ensures the
  // glyph fill reclaims the chosen colour even when the fast path re-colours
  // a span that sits inside a gradient-painted container.
  el.style.setProperty("-webkit-text-fill-color", color);
}

/** Walk every descendant element carrying an inline `style` attribute in
 *  `root` — spans AND semantic tags (`<strong>`, `<em>`, `<u>`, `<b>`, `<i>`,
 *  `<mark>`, `<code>`, …) — strip the colour-conflict properties, and unwrap
 *  `<span>` elements that become style-less. Semantic tags whose style
 *  becomes empty are left in place: they carry SEMANTIC meaning, not just
 *  presentation, so we never remove the tag itself.
 *
 *  Orthogonal styling (font-size, weight, style, decoration, family,
 *  letter-spacing) stays untouched so the user's non-colour typography work
 *  survives a recolour.
 *
 *  Historical: this function used to target `span[style]` only, which meant
 *  `<strong style="color: red">HELLO</strong>` kept its `color: red` across
 *  a recolour — the new wrap's `color` lost to CSS specificity on the inner
 *  strong, and the user saw no visual change. Widened in the "edit-text
 *  multicolor" fix pass; paired with `inline-computed-style.ts` no longer
 *  inlining `color` / `-webkit-text-fill-color` on semantic tags on open. */
export function flattenColorPropsInSubtree(root: ParentNode): void {
  const styled = Array.from(root.querySelectorAll("[style]"));
  for (const node of styled) {
    const el = node as HTMLElement;
    let changed = false;
    for (const prop of COLOR_CONFLICT_PROPS) {
      if (el.style.getPropertyValue(prop)) {
        el.style.removeProperty(prop);
        changed = true;
      }
    }
    if (!changed) continue;
    const remaining = (el.getAttribute("style") ?? "").trim();
    if (!remaining) {
      if (el.tagName.toLowerCase() === "span") {
        // Spans were purely a colour wrapper; unwrap so the DOM stays flat.
        const parent = el.parentNode;
        if (parent) {
          while (el.firstChild) parent.insertBefore(el.firstChild, el);
          parent.removeChild(el);
        }
      } else {
        // Semantic tag — keep it, just drop the empty style attr.
        el.removeAttribute("style");
      }
    }
  }
}

/** Unwrap any empty styled `<span>` ancestors of `wrap` up to `overlayRoot`.
 *  An ancestor is "empty around the child" when removing the child leaves
 *  it with no other content-bearing descendants. */
function unwrapEmptyStyledAncestors(wrap: Element, overlayRoot: HTMLElement): void {
  let parent = wrap.parentElement;
  while (parent && parent !== overlayRoot && parent.tagName.toLowerCase() === "span") {
    if (!isEmptyAround(parent, wrap)) break;
    const grandparent = parent.parentNode;
    if (!grandparent) break;
    grandparent.insertBefore(wrap, parent);
    grandparent.removeChild(parent);
    parent = wrap.parentElement;
  }
}

function isEmptyAround(parent: Element, child: Element): boolean {
  for (const node of Array.from(parent.childNodes)) {
    if (node === child) continue;
    if (node.nodeType === 3 /* TEXT_NODE */) {
      if ((node.textContent ?? "").length > 0) return false;
    } else if (node.nodeType === 1 /* ELEMENT_NODE */) {
      return false;
    }
  }
  return true;
}

/** Test helper export: inspect whether the CURRENT selection lies inside a
 *  given root and covers a non-empty range. Used in tests and as a guard
 *  before the toolbar promotes a color pick to per-range wrap. */
export function selectionIsInsideOverlay(overlayRoot: HTMLElement): boolean {
  const win = overlayRoot.ownerDocument?.defaultView ?? (typeof window !== "undefined" ? window : null);
  // `getSelection` can be absent on non-browser DOM impls (linkedom in tests,
  // degraded iframes mid-unload). Guard the method existence separately from
  // the window existence so we bail cleanly instead of throwing.
  const sel = typeof win?.getSelection === "function" ? win.getSelection() : null;
  if (!sel || sel.rangeCount === 0) return false;
  const range = sel.getRangeAt(0);
  if (range.collapsed) return false;
  const ancestor = range.commonAncestorContainer;
  return overlayRoot.contains(ancestor) || ancestor === overlayRoot;
}

/**
 * Strip the given inline CSS property (e.g. `"font-weight"`, `"font-size"`,
 * `"font-family"`) from every descendant of `root` that carries it inline.
 *
 * Why: the overlay mount step (`inlineColorStyles`) inlines `font-weight` on
 * every descendant for semantic-tag fidelity — so `<strong>` renders with its
 * iframe-CSS weight in the parent-frame overlay. That's useful for READING
 * the source, but catastrophic for WRITING when a subsequent edit WRAPS the
 * selection in a new styled span: CSS specificity makes any inner inlined
 * override of the same prop win over the new wrap. Result: "changed weight,
 * nothing happened" for any text that was already inside an inlined span.
 *
 * Used by two paths:
 *   - The whole-overlay PROMOTE path (no selection) that updates root state
 *     and wants that state to actually take visual effect.
 *   - The per-range SLOW path in `applyInlineStyleToSelection`, which runs
 *     this on the extracted fragment before wrapping so the new wrap's value
 *     dominates.
 *
 * Leaves other inline styles (color, font-style, italic, etc.) untouched so
 * the user's orthogonal typography work survives a font change.
 *
 * Pure-ish: mutates `root`'s subtree. Caller is responsible for any state
 * update that relies on this visibly reflecting. Accepts `ParentNode` so
 * both live Elements and DocumentFragments work.
 */
export function stripInlinePropFromDescendants(root: ParentNode, prop: string): void {
  const styled = Array.from(root.querySelectorAll("[style]"));
  for (const node of styled) {
    const el = node as HTMLElement;
    if (!el.style.getPropertyValue(prop)) continue;
    el.style.removeProperty(prop);
    // Remove the style attribute entirely when empty so the DOM stays tidy
    // across repeated edits — otherwise we accumulate `style=""` on elements
    // that once carried a single prop we've since cleared.
    const remaining = (el.getAttribute("style") ?? "").trim();
    if (!remaining) el.removeAttribute("style");
  }
}

/**
 * Wrap the current selection in a `<span style="{prop}: {value}">` — per-range
 * application of font-size / font-family / any single inline CSS property.
 *
 * Mirrors `applyColorToSelection`'s contract: returns `false` when there's no
 * selection to operate on (collapsed caret, range outside overlay, no live
 * selection at all) so the caller can fall back to a whole-element update.
 * Returns `true` on successful DOM change.
 *
 * Fast path: if the range exactly covers an existing styled element, merge
 * the new prop into that element's inline style in place. Avoids nesting
 * wrappers on repeated clicks (stepper / slider on the same selection).
 *
 * Slow path: extract the selected contents, STRIP the same prop from any
 * descendant that carries it inline (so CSS specificity doesn't undo the
 * outer wrap — same defence as `flattenColorPropsInSubtree` does for
 * colour), wrap the fragment in a fresh styled `<span>`, reinsert, then
 * re-select the wrap's contents so a follow-up click hits the fast path.
 */
export function applyInlineStyleToSelection(overlayRoot: HTMLElement, prop: string, value: string): boolean {
  const win = overlayRoot.ownerDocument?.defaultView ?? (typeof window !== "undefined" ? window : null);
  // `getSelection` can be absent on non-browser DOM impls (linkedom in tests,
  // degraded iframes mid-unload). Guard the method existence separately from
  // the window existence so we bail cleanly instead of throwing.
  const sel = typeof win?.getSelection === "function" ? win.getSelection() : null;
  if (!sel || sel.rangeCount === 0) return false;
  const range = sel.getRangeAt(0);
  if (range.collapsed) return false;
  const ancestor = range.commonAncestorContainer;
  if (!overlayRoot.contains(ancestor) && ancestor !== overlayRoot) return false;

  const doc = overlayRoot.ownerDocument;
  if (!doc) return false;

  const enclosing = findEnclosingStyledElement(range, overlayRoot);
  if (enclosing && range.toString() === (enclosing.textContent ?? "")) {
    (enclosing as HTMLElement).style.setProperty(prop, value);
    // Any inner styled descendant that ALSO set this prop would override the
    // outer we just wrote — strip so the new value actually wins.
    stripInlinePropFromDescendants(enclosing, prop);
    return true;
  }

  const fragment = range.extractContents();
  stripInlinePropFromDescendants(fragment, prop);

  const span = doc.createElement("span");
  span.setAttribute("style", `${prop}: ${value}`);
  span.appendChild(fragment);
  range.insertNode(span);

  // Re-select the wrap so a rapid follow-up click lands on the fast path
  // (prevents wrapper nesting under stepper spam).
  const newRange = doc.createRange();
  newRange.selectNodeContents(span);
  sel.removeAllRanges();
  sel.addRange(newRange);

  return true;
}

/** Walk upward from the range's common ancestor looking for a styled element
 *  still inside `overlayRoot`. Matches ANY element carrying an inline `style`
 *  attribute — span, strong, em, u, b, i, mark, code, … — not just span.
 *  Returns null if the walk hits `overlayRoot` or a non-element ancestor
 *  first.
 *
 *  Exported for tests; the `range` parameter is intentionally typed as the
 *  Range-shaped subset we actually use (commonAncestorContainer only), so the
 *  test file can pass a linkedom Node without a full Range polyfill. */
export function findEnclosingStyledElement(
  range: { commonAncestorContainer: Node },
  overlayRoot: HTMLElement,
): Element | null {
  let node: Node | null = range.commonAncestorContainer;
  if (!node) return null;
  if (node.nodeType === 3 /* TEXT_NODE */) node = node.parentNode;
  while (node && node !== overlayRoot && node.nodeType === 1) {
    const el = node as Element;
    if (el.hasAttribute("style")) return el;
    node = node.parentNode;
  }
  return null;
}
