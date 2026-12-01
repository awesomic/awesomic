/**
 * Allowlist-based HTML sanitiser for inline rich-text edits.
 *
 * Users can now replace the `innerHTML` of a heading / paragraph / button
 * with rich content (multi-colour spans). Every fragment that hits the server
 * goes through this sanitiser BEFORE it's written to disk. Anything outside
 * the allowlist rejects the whole fragment — no partial application, no
 * silent stripping.
 *
 * Scope intentionally narrow:
 *   - Tags: `span`, `br`, plus 16 pure-presentational inline tags
 *     (`strong`, `em`, `b`, `i`, `u`, `mark`, `small`, `sub`, `sup`, `code`,
 *     `kbd`, `samp`, `cite`, `var`, `abbr`, `time`). Every tag on the list
 *     is safe in isolation — no intrinsic attribute semantics like
 *     `href` / `src` that would require a separate attack-surface review.
 *     Explicitly EXCLUDED: `<a>`, `<img>`, `<script>`, `<style>`, `<iframe>`,
 *     `<object>`, `<embed>`, plus every block-level tag. Truth source is
 *     `ALLOWED_TAGS` below; keep this doc in sync with it.
 *   - Attributes: `style` only. No `class`, `id`, `data-*`, `on*`, `href`, …
 *   - Style properties: `color`, `font-size`, `font-weight`, `font-family`,
 *     `text-align`, plus the four properties needed for gradient text
 *     (`background`, `background-clip`, `-webkit-background-clip`,
 *     `-webkit-text-fill-color`). Gradient VALUES are accepted but gradient
 *     APPLICATION in the UI is v2 — v1 just preserves existing gradients.
 *   - Style values: reuse the `validateStylePatch` regex verbatim for the
 *     existing five properties, and a gradient-aware regex for the gradient
 *     four. Deny on first match of `<>{};@`, comments, `javascript:`,
 *     `expression(`, or `url(` (SSRF / data exfil vector).
 *
 * Size limits:
 *   - 16 KB total fragment (2× the existing MAX_TEXT_LEN of 8 KB)
 *   - 256 char cap per style value
 *   - 8 levels of nesting — blocks pathological span bombs
 *   - 256 elements total — belt-and-suspenders against quadratic parse cases
 */

import { parseHTML } from "linkedom";

/**
 * Tag allowlist. Kept to pure-presentational inline elements — every tag
 * here is safe in isolation (no intrinsic attribute semantics like href/src
 * that we'd have to allow). Combined with the `style`-only attribute
 * allowlist below, even `<strong>` can't carry an attacker payload.
 *
 * Explicitly EXCLUDED: `<a>` (href is a whole separate attack surface),
 * `<font>` (deprecated attributes), `<img>` / `<iframe>` / `<script>` / `<style>`.
 */
const ALLOWED_TAGS = new Set([
  "span",
  "br",
  "strong",
  "em",
  "b",
  "i",
  "u",
  "mark",
  "small",
  "sub",
  "sup",
  "code",
  "kbd",
  "samp",
  "cite",
  "var",
  "abbr",
  "time",
]);
const ALLOWED_ATTRS = new Set(["style"]);

/** Kept in sync with `STYLE_PATCH_KEYS` in edit-text.ts for the five editable
 *  props (color/font-size/font-weight/font-family/text-align, kebab-cased for
 *  `style` attributes), plus gradient helpers, plus two semantic-tag fidelity
 *  props — font-style and text-decoration — inlined by the UI overlay's
 *  `inlineComputedStyles` step so <em>/<strong>/<u> render in the overlay
 *  with the iframe's CSS (which may override UA defaults) rather than with
 *  the parent frame's UA defaults. Also includes two typographic props
 *  (`letter-spacing`, `line-height`) commonly emitted inline by the AI
 *  renderer on headings and body copy — needed so the sanitiser doesn't
 *  reject element-mode commits that carry the original typography intent. */
const ALLOWED_STYLE_PROPS_KEBAB = new Set([
  "color",
  "font-size",
  "font-weight",
  "font-family",
  "text-align",
  "background",
  "background-clip",
  "-webkit-background-clip",
  "-webkit-text-fill-color",
  "font-style",
  "text-decoration",
  "letter-spacing",
  "line-height",
]);

/** Reject patterns. Deny on first match — this mirrors edit-text.ts's
 *  `validateStylePatch` regex, with `url(` added because gradient values are
 *  now allowed and `url()` inside them is the obvious injection vector.
 *
 *  Backslash (`\`) is denied too: the browser's CSS parser decodes escapes
 *  like `\75 rl(` → `url(` and `ja\76 ascript:` → `javascript:`, bypassing
 *  the literal word-match rules above. No legitimate value in our allowlist
 *  (colors, sizes, weights, gradient keywords, font names) needs an escape,
 *  so any backslash is rejected as an injection attempt.
 *
 *  `image-set(` / `cross-fade(` are blocked too: each CSS image function
 *  can fetch an external resource (a bare quoted URL, not necessarily
 *  wrapped in `url(...)`), so the outer function name is the stable deny
 *  target. `-webkit-image-set(` is caught by the same `image-set\(` clause
 *  because the vendor prefix ends with `-image-set(`. None of these
 *  functions are needed in our allowlist — `background` is only permitted
 *  for gradient text-fill.
 *
 *  `-moz-element(` (Firefox) and `-webkit-canvas(` (legacy WebKit) are
 *  element-reference image sources — `-moz-element(#hero)` paints the DOM
 *  element matching `#hero` into the background, `-webkit-canvas(name)` does
 *  the same for a named canvas. Same-origin only, so the attack surface is
 *  limited to rendering other artifact DOM as a background inside the same
 *  file, but the sanitiser's stated contract is to reject *any* non-gradient
 *  image function. Both are zero-legit-use in our allowlist — deny. */
const STYLE_VALUE_DENY =
  /[<>;{}@\\]|\/\*|\*\/|expression\s*\(|javascript:|url\s*\(|image-set\s*\(|cross-fade\s*\(|-moz-element\s*\(|-webkit-canvas\s*\(/i;

const MAX_HTML_SIZE = 16 * 1024;
const MAX_STYLE_VALUE = 256;
const MAX_NESTING = 8;
const MAX_ELEMENTS = 256;

export type SanitizeResult = { ok: true; html: string } | { ok: false; error: string };

export function sanitizeHtmlFragment(input: string): SanitizeResult {
  if (typeof input !== "string") return { ok: false, error: "html must be a string" };
  if (input.length > MAX_HTML_SIZE) return { ok: false, error: "html too large" };

  // Wrap in a sentinel root so we can reliably extract just the fragment's
  // innerHTML after parsing (linkedom parses bare fragments into body).
  //
  // Select the sentinel STRUCTURALLY (body.firstElementChild) rather than by
  // id. A previous `doc.getElementById("__frag__")` returned the wrong node
  // when user input contained `<div id="__frag__">…` — `getElementById`
  // returns the first match in document order, which becomes the inner
  // user-supplied div, and `root.innerHTML` then silently drops everything
  // outside it. Not a security bypass (dropped content isn't persisted), but
  // content-integrity. No id on the wrapper → no collision.
  let doc: Document;
  try {
    ({ document: doc } = parseHTML(`<!DOCTYPE html><html><body><div>${input}</div></body></html>`) as {
      document: Document;
    });
  } catch (err) {
    return { ok: false, error: `parse error: ${String(err)}` };
  }

  const root = doc.body?.firstElementChild as Element | null;
  if (!root) return { ok: false, error: "parse produced no root" };

  // Walk the tree iteratively. Validate each element; reject on first
  // violation.
  let elementCount = 0;
  const stack: Array<{ el: Element; depth: number }> = [];
  for (const child of Array.from(root.children)) {
    stack.push({ el: child, depth: 1 });
  }

  while (stack.length > 0) {
    const { el, depth } = stack.pop() as { el: Element; depth: number };
    elementCount++;
    if (elementCount > MAX_ELEMENTS) return { ok: false, error: "too many elements" };
    if (depth > MAX_NESTING) return { ok: false, error: "html too deeply nested" };

    const tag = el.tagName.toLowerCase();
    if (!ALLOWED_TAGS.has(tag)) {
      return { ok: false, error: `tag not allowed: ${tag}` };
    }

    // Attribute allowlist — reject any attribute not in the list.
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (!ALLOWED_ATTRS.has(name)) {
        return { ok: false, error: `attribute not allowed on ${tag}: ${name}` };
      }
    }

    // If there's a style attribute, validate each declaration.
    const rawStyle = el.getAttribute("style");
    if (rawStyle !== null) {
      const styleErr = validateInlineStyle(rawStyle);
      if (styleErr !== null) return { ok: false, error: `${tag} style: ${styleErr}` };
    }

    for (const child of Array.from(el.children)) {
      stack.push({ el: child, depth: depth + 1 });
    }
  }

  return { ok: true, html: root.innerHTML };
}

/** Split a `style` attribute on top-level `;`, ignoring semicolons that
 *  appear inside quoted CSS strings. `font-family: 'Arial; bold'` is ONE
 *  declaration, not two. A naive `raw.split(";")` would produce two
 *  fragments ("font-family: 'Arial" and " bold'") and the second would
 *  pass property-name validation because the colon-split logic inside the
 *  caller looks for a colon-prefix — silently promoting an injected value
 *  fragment into its own declaration. `STYLE_VALUE_DENY` + per-property
 *  allowlist catches this in practice (the orphan value ends with a stray
 *  quote / no allowed key), but cleanly splitting here upholds the
 *  "one value per declaration" invariant that the rest of the validator
 *  assumes. */
function splitCssDeclarations(raw: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i] as string;
    if (quote) {
      current += c;
      if (c === quote) quote = null;
    } else if (c === "'" || c === '"') {
      quote = c;
      current += c;
    } else if (c === ";") {
      parts.push(current);
      current = "";
    } else {
      current += c;
    }
  }
  if (current) parts.push(current);
  return parts;
}

/** Parse and validate every declaration in a single `style` attribute.
 *  Returns null on success, an error string on rejection. */
function validateInlineStyle(raw: string): string | null {
  // Use the quote-aware splitter so a `;` inside a quoted CSS string (e.g.
  // `font-family: 'Arial; Bold'`) is NOT treated as a declaration boundary.
  for (const decl of splitCssDeclarations(raw)) {
    const trimmed = decl.trim();
    if (!trimmed) continue; // empty declaration (trailing semicolons) — ok
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx < 0) return `malformed declaration: ${truncate(trimmed)}`;
    const propRaw = trimmed.slice(0, colonIdx).trim();
    const value = trimmed.slice(colonIdx + 1).trim();
    const prop = propRaw.toLowerCase();

    if (!ALLOWED_STYLE_PROPS_KEBAB.has(prop)) {
      return `property not allowed: ${prop}`;
    }
    if (!value) return `empty value for ${prop}`;
    if (value.length > MAX_STYLE_VALUE) return `value too large for ${prop}`;
    if (STYLE_VALUE_DENY.test(value)) return `disallowed content in ${prop} value`;
  }
  return null;
}

function truncate(s: string, max = 40): string {
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}
