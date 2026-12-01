/**
 * Visual-editor source patch-engine (§52 PR-1 foundation).
 *
 * Pure logic that turns a set of element edits into a *lossless, idempotent*
 * patch of the artifact's source HTML — the persistence half of the editor.
 * No DOM mutation, no IO: the parent fetches the source HTML (it already does
 * in `HtmlPreview`), applies edits here, and writes the result back via the
 * existing `cwd-files` PUT.
 *
 * Decisions are fixed by the PR-0 spike (plan §52.3-ter / §52.4):
 *   - identity  = nth-of-type CSS selector (same scheme comment pins use); no
 *                 `data-edit-id` injected into the source.
 *   - encoding  = a `<style>` rule wrapped in a media query for the editing
 *                 viewport, so a desktop edit can't silently break mobile.
 *   - serialize = a targeted string upsert of one `<!--somic-edits--><style
 *                 id="somic-edits">…</style>` block before `</head>` — NOT a
 *                 full DOMParser→serialize (which drifts whitespace/attrs).
 *   - safety    = at persist, a selection whose selector doesn't resolve in the
 *                 *source* string (or whose text mismatches) is a JS-generated
 *                 node → not persistable → the caller blocks it with a message.
 */

import type { PreviewEditViewport } from "./preview-edit-protocol";
import { PREVIEW_EDIT_DESKTOP_MIN_WIDTH, PREVIEW_EDIT_MOBILE_MAX_WIDTH } from "./preview-edit-protocol";

export const SOMIC_EDITS_STYLE_ID = "somic-edits";
export const SOMIC_EDITS_MARKER = "<!--somic-edits-->";

/** One persisted style edit. `property` is the camelCase DOM key (`fontSize`). */
export interface StyleEdit {
  selector: string;
  property: string;
  value: string;
  viewport: PreviewEditViewport;
}

/**
 * One persisted text-content edit. Unlike a style edit (which lives in the
 * `somic-edits` `<style>` block) a text edit rewrites the element's text *in
 * place* in the body — so it carries the original source text run as the anchor
 * to replace. `value` keeps the original surrounding whitespace so the source
 * layout is preserved.
 */
export interface TextEdit {
  selector: string;
  value: string;
  originalText: string;
}

/**
 * One persisted image-swap edit. Like a text edit it rewrites the body in place,
 * but the anchor (the element's *original* `src`) can't come from the live iframe
 * — the preview inliner rewrites every `img[src]` to a data: URL on load, so the
 * runtime only ever sees the inlined value. The original source `src` is instead
 * read back from the pristine source by selector at persist time. `value` is the
 * new (workspace-relative) reference.
 */
export interface ImageEdit {
  selector: string;
  value: string;
}

export type PersistabilityReason = "not-found" | "text-mismatch" | "unverifiable" | "count-mismatch" | "ambiguous";

export interface PersistabilityResult {
  persistable: boolean;
  reason?: PersistabilityReason;
}

/** `fontSize` → `font-size`, `backgroundColor` → `background-color`. */
export function cssPropertyToKebab(property: string): string {
  return property.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}

/**
 * Inverse of `cssPropertyToKebab`: `font-size` → `fontSize`,
 * `-webkit-text-fill-color` → `WebkitTextFillColor`. A leading dash (vendor
 * prefix) yields an empty first segment, so the prefix itself is capitalised.
 */
export function cssPropertyToCamel(property: string): string {
  return property
    .split("-")
    .map((part, i) => (i === 0 ? part : part.charAt(0).toUpperCase() + part.slice(1)))
    .join("");
}

/** The `@media` prelude for one editing viewport. */
function mediaPrelude(viewport: PreviewEditViewport): string {
  return viewport === "desktop"
    ? `@media (min-width: ${PREVIEW_EDIT_DESKTOP_MIN_WIDTH}px)`
    : `@media (max-width: ${PREVIEW_EDIT_MOBILE_MAX_WIDTH}px)`;
}

/** `selector{prop:val;…}` with declarations sorted for deterministic output. */
function declarationBlock(selector: string, declarations: Record<string, string>): string {
  const body = Object.keys(declarations)
    .sort()
    .map((prop) => `${cssPropertyToKebab(prop)}: ${declarations[prop]};`)
    .join(" ");
  return `${selector} { ${body} }`;
}

/**
 * One viewport-scoped rule for a single selector. Exposed as a tested primitive;
 * `serializeStyleEdits` coalesces many of these.
 */
export function buildMediaScopedRule(
  selector: string,
  declarations: Record<string, string>,
  viewport: PreviewEditViewport,
): string {
  return `${mediaPrelude(viewport)} { ${declarationBlock(selector, declarations)} }`;
}

type ViewportGroups = Record<PreviewEditViewport, Map<string, Record<string, string>>>;

/**
 * Reduce edits to the CSS text for the `somic-edits` block. Later edits to the
 * same (viewport, selector, property) overwrite earlier ones, so re-serializing
 * an edit session naturally coalesces (the upsert then replaces the block).
 * Empty input → empty string (caller removes the block).
 */
export function serializeStyleEdits(edits: readonly StyleEdit[]): string {
  const groups: ViewportGroups = { desktop: new Map(), mobile: new Map() };
  for (const edit of edits) {
    const bySelector = groups[edit.viewport];
    const decls = bySelector.get(edit.selector) ?? {};
    decls[edit.property] = edit.value;
    bySelector.set(edit.selector, decls);
  }

  const lines: string[] = [];
  for (const viewport of ["desktop", "mobile"] as const) {
    const bySelector = groups[viewport];
    if (bySelector.size === 0) continue;
    const inner = Array.from(bySelector.keys())
      .sort()
      .map((selector) => declarationBlock(selector, bySelector.get(selector) as Record<string, string>))
      .join("\n  ");
    lines.push(`${mediaPrelude(viewport)} {\n  ${inner}\n}`);
  }
  return lines.join("\n");
}

const SOMIC_EDITS_BLOCK_RE = new RegExp(
  `${SOMIC_EDITS_MARKER}\\s*<style id="${SOMIC_EDITS_STYLE_ID}">[\\s\\S]*?</style>`,
  "i",
);

/**
 * Insert or replace the single `somic-edits` style block, touching nothing else
 * in the source (lossless). Idempotent: a second upsert replaces the block
 * rather than appending. Empty `cssText` removes the block entirely.
 */
export function upsertSomicEditsBlock(html: string, cssText: string): string {
  const stripped = html.replace(SOMIC_EDITS_BLOCK_RE, "");
  if (cssText.trim().length === 0) return stripped;

  const block = `${SOMIC_EDITS_MARKER}<style id="${SOMIC_EDITS_STYLE_ID}">\n${cssText}\n</style>`;
  if (/<\/head>/i.test(stripped)) {
    return stripped.replace(/<\/head>/i, `${block}</head>`);
  }
  if (/<\/body>/i.test(stripped)) {
    return stripped.replace(/<\/body>/i, `${block}</body>`);
  }
  return `${stripped}${block}`;
}

/**
 * Split a `prop: val; prop2: val2;` declaration body on top-level `;` only —
 * semicolons inside `url(...)` (data URLs) or quotes stay attached to the value,
 * so gradient / data-URL values survive a parse round-trip.
 */
function splitDeclarations(body: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let current = "";
  for (const ch of body) {
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    if (ch === ";" && depth === 0) {
      if (current.trim()) out.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

/**
 * Parse the persisted `somic-edits` block back into `StyleEdit`s — the exact
 * inverse of `serializeStyleEdits`, so a re-entered edit session can recover
 * everything already persisted (without it, the block regenerates from the fresh
 * store and silently drops prior-session edits). Reads only the block's own
 * output shape (media prelude → selector → declarations), so it never touches
 * author CSS. Returns [] when there is no block.
 */
export function parseSomicEditsBlock(html: string): StyleEdit[] {
  const block = html.match(new RegExp(`<style id="${SOMIC_EDITS_STYLE_ID}">([\\s\\S]*?)</style>`, "i"));
  if (!block) return [];
  const css = block[1] ?? "";
  const edits: StyleEdit[] = [];
  const mediaRe = /@media\s*\(([^)]*)\)\s*\{/gi;
  let media: RegExpExecArray | null = mediaRe.exec(css);
  while (media !== null) {
    const viewport: PreviewEditViewport = /min-width/i.test(media[1] ?? "") ? "desktop" : "mobile";
    let depth = 1;
    let i = mediaRe.lastIndex;
    const start = i;
    while (i < css.length && depth > 0) {
      const ch = css[i];
      if (ch === "{") depth++;
      else if (ch === "}") depth--;
      if (depth === 0) break;
      i++;
    }
    const inner = css.slice(start, i);
    const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
    let rule: RegExpExecArray | null = ruleRe.exec(inner);
    while (rule !== null) {
      const selector = (rule[1] ?? "").trim();
      if (selector) {
        for (const decl of splitDeclarations(rule[2] ?? "")) {
          const colon = decl.indexOf(":");
          if (colon !== -1) {
            const property = cssPropertyToCamel(decl.slice(0, colon).trim());
            const value = decl.slice(colon + 1).trim();
            if (property && value) edits.push({ selector, property, value, viewport });
          }
        }
      }
      rule = ruleRe.exec(inner);
    }
    mediaRe.lastIndex = i + 1;
    media = mediaRe.exec(css);
  }
  return edits;
}

/** Identity of a style slot — one declaration per (viewport, selector, property). */
function styleEditKey(edit: StyleEdit): string {
  return `${edit.viewport}|${edit.selector}|${edit.property}`;
}

/**
 * Merge `incoming` edits over `base`, upserting by (viewport, selector,
 * property) so a re-edit of the same slot wins and everything else is kept.
 */
export function mergeStyleEdits(base: readonly StyleEdit[], incoming: readonly StyleEdit[]): StyleEdit[] {
  const out = base.slice();
  for (const edit of incoming) {
    const key = styleEditKey(edit);
    const idx = out.findIndex((e) => styleEditKey(e) === key);
    if (idx === -1) out.push(edit);
    else out[idx] = edit;
  }
  return out;
}

/**
 * Serialize + upsert in one step — the persistence entry point. Additive on
 * purpose: incoming edits are merged over whatever the block already holds, so
 * persisting across separate edit sessions accumulates rather than clobbers.
 * (The store resets its edits on every edit-mode entry, so without this merge a
 * new session's first write would wipe every prior-session style edit.) Passing
 * `[]` therefore preserves an existing block; a session that wants to clear its
 * own block must apply against the pristine (block-free) base it entered on.
 */
export function applyStyleEditsToSource(html: string, edits: readonly StyleEdit[]): string {
  // Nothing to merge: leave the block byte-for-byte. Re-serializing it would
  // reorder declarations someone else wrote (`font` after `font-size`) and
  // change what they render, even when every style edit was dropped.
  if (edits.length === 0) return html;
  const merged = mergeStyleEdits(parseSomicEditsBlock(html), edits);
  return upsertSomicEditsBlock(html, serializeStyleEdits(merged));
}

/** Escape a raw string for use as HTML text content (never as an attribute). */
function escapeHtmlText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Count non-overlapping occurrences of `needle` in `haystack`. */
function occurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  return haystack.split(needle).length - 1;
}

/** Common named HTML entities in generated marketing copy — numeric refs are
 *  handled generically, so this only needs the frequent named ones. */
const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  copy: "©",
  reg: "®",
  trade: "™",
  times: "×",
  divide: "÷",
  deg: "°",
  plusmn: "±",
  bull: "•",
  middot: "·",
  euro: "€",
  pound: "£",
  cent: "¢",
  laquo: "«",
  raquo: "»",
  rarr: "→",
  larr: "←",
  uarr: "↑",
  darr: "↓",
};

/**
 * Decode the HTML entities a text node may carry in the source so it can be
 * compared to the runtime's already-decoded run (§71: `Hello&nbsp;World` in
 * source must match the runtime `Hello World`). Numeric refs are fully
 * supported; only common named refs are, and an unknown named ref is left
 * verbatim — which just means that run won't match and the edit safely skips.
 */
function decodeEntities(raw: string): string {
  return raw.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (match, body: string) => {
    if (body[0] === "#") {
      const codePoint =
        body[1] === "x" || body[1] === "X" ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
      if (!Number.isFinite(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) return match;
      try {
        return String.fromCodePoint(codePoint);
      } catch {
        return match;
      }
    }
    return NAMED_ENTITIES[body] ?? match;
  });
}

interface TextNodeSpan {
  /** Byte offset of the opening `>` boundary. */
  start: number;
  /** Length of the whole `>inner<` span. */
  len: number;
  /** Raw (still entity-encoded) inner text. */
  inner: string;
}

/**
 * Candidate text-node spans in the raw source, in byte order: `>…<` runs with no
 * angle brackets inside. A real text node always has this shape, but so can some
 * NON-text content — notably an HTML comment (`<!-- >x< -->`) or angle brackets
 * embedded in a comment/script. This scan is deliberately loose; it does NOT by
 * itself guarantee a span is editable text. Safety comes downstream: the caller
 * cross-checks the span count against the parsed DOM's matching text nodes and
 * re-parses to verify the selected element actually changed, so a spurious span
 * fails the guard rather than being edited.
 */
function textNodeSpans(html: string): TextNodeSpan[] {
  const spans: TextNodeSpan[] = [];
  const re = />([^<>]*)</g;
  let m: RegExpExecArray | null = re.exec(html);
  while (m !== null) {
    spans.push({ start: m.index, len: m[0].length, inner: m[1] ?? "" });
    m = re.exec(html);
  }
  return spans;
}

/** Collect, in document order, every text node whose value equals `value`. */
function collectTextNodes(root: Node, value: string, out: Node[]): void {
  for (const child of Array.from(root.childNodes)) {
    if (child.nodeType === 3) {
      if (child.nodeValue === value) out.push(child);
    } else if (child.nodeType === 1) {
      collectTextNodes(child, value, out);
    }
  }
}

/** Byte range of the `>inner<` span to overwrite. */
interface ResolvedTextAnchor {
  start: number;
  len: number;
}

/**
 * Resolve where in the source string a text edit must be applied (§71 root-cause).
 *
 * The old anchor was the bare `originalText` matched globally with a "must occur
 * exactly once" gate — so any innocuous duplicate phrase (a `<title>` echo, a
 * repeated label) silently dropped the edit. Instead we locate the *specific*
 * text node: match candidate source spans by their *decoded* inner (so entity
 * forms like `&nbsp;`/`&mdash;` compare equal to the runtime run) and pick the
 * one at the target's document-order position (via the edit's `selector`). The
 * caller then re-parses and verifies the right node actually changed, so a
 * misaligned pick (abnormal parser reordering) fails safe rather than corrupting.
 *
 * Reasons it can't be persisted (surfaced to the user by B2, never a silent
 * revert): `not-found` (selector resolves to nothing → JS-generated node),
 * `text-mismatch` (element has no direct text node with that run), `count-mismatch`
 * (decoded source spans ≠ matching DOM text nodes → ambiguous). Without a
 * `DOMParser` it degrades to a decoded-span *global-unique* match.
 */
function resolveTextAnchor(html: string, edit: TextEdit): ResolvedTextAnchor | { reason: PersistabilityReason } {
  const matchingSpans = textNodeSpans(html).filter((s) => decodeEntities(s.inner) === edit.originalText);

  if (typeof DOMParser === "undefined") {
    const [only] = matchingSpans;
    if (matchingSpans.length === 1 && only) return { start: only.start, len: only.len };
    return { reason: "unverifiable" };
  }

  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(html, "text/html");
  } catch {
    return { reason: "not-found" };
  }
  let el: Element | null;
  try {
    el = doc.querySelector(edit.selector);
  } catch {
    return { reason: "not-found" };
  }
  if (!el) return { reason: "not-found" };

  const target = Array.from(el.childNodes).find((n) => n.nodeType === 3 && n.nodeValue === edit.originalText);
  if (!target) return { reason: "text-mismatch" };

  const matches: Node[] = [];
  collectTextNodes(doc, edit.originalText, matches);
  const index = matches.indexOf(target);
  const span = matchingSpans.length === matches.length && index >= 0 ? matchingSpans[index] : undefined;
  if (!span) return { reason: "count-mismatch" };
  return { start: span.start, len: span.len };
}

/**
 * Confirm a candidate patch actually edited the *selected* element's text to the
 * new value — the safety net that makes the anchor sound. If parser reordering or
 * an ambiguous run caused the byte-range pick to land on the wrong node, the
 * selected element still holds its old text here, so we reject the patch and skip
 * (honest signal) instead of silently corrupting an unrelated run.
 */
function verifyEditApplied(html: string, edit: TextEdit): boolean {
  if (typeof DOMParser === "undefined") return true;
  try {
    const el = new DOMParser().parseFromString(html, "text/html").querySelector(edit.selector);
    if (!el) return false;
    // Compare the element's own (direct) text to the new value. Joining handles
    // clearing to empty: an emptied element has ZERO text-node children, so its
    // direct text is "" — which correctly equals an empty `edit.value` (a `.some`
    // check would wrongly fail here and silently revert the clear).
    const directText = Array.from(el.childNodes)
      .filter((n) => n.nodeType === 3)
      .map((n) => n.nodeValue ?? "")
      .join("");
    return directText === edit.value;
  } catch {
    return false;
  }
}

/** One text edit that could not be persisted, with the reason (see B2 signal). */
export interface SkippedTextEdit {
  selector: string;
  reason: PersistabilityReason;
}

/**
 * Single source of truth for the text-edit persist pass: patches every edit it
 * can anchor AND verify, and records the reason for every one it can't. Edits are
 * applied against the *running* output so two edits sharing an identical run (e.g.
 * two `Security` labels) each target their own occurrence by document order.
 */
function applyTextEditsInternal(
  html: string,
  textEdits: readonly TextEdit[],
): {
  html: string;
  skipped: SkippedTextEdit[];
} {
  let out = html;
  const skipped: SkippedTextEdit[] = [];
  for (const edit of textEdits) {
    if (edit.originalText.length === 0 || edit.value === edit.originalText) continue;
    const resolved = resolveTextAnchor(out, edit);
    if ("reason" in resolved) {
      skipped.push({ selector: edit.selector, reason: resolved.reason });
      continue;
    }
    const candidate = `${out.slice(0, resolved.start)}>${escapeHtmlText(edit.value)}<${out.slice(resolved.start + resolved.len)}`;
    if (!verifyEditApplied(candidate, edit)) {
      // The chosen span didn't land on the selected node (ambiguous run / abnormal
      // parser reordering) — distinct from the resolve-time count guard.
      skipped.push({ selector: edit.selector, reason: "ambiguous" });
      continue;
    }
    out = candidate;
  }
  return { html: out, skipped };
}

/**
 * Apply text edits in place, anchored per text node (§71). Each edit rewrites its
 * own boundaried source run with the escaped new value; a run that can't be
 * uniquely located (JS-generated, mismatched, or ambiguous in the raw source) is
 * skipped, never guessed. Idempotent against the pristine base.
 */
export function applyTextEditsToSource(html: string, textEdits: readonly TextEdit[]): string {
  return applyTextEditsInternal(html, textEdits).html;
}

/**
 * Which text edits would NOT persist against this source, and why (§71 B2). The
 * persistence layer uses this to honestly signal silently-dropped edits instead
 * of letting them revert with no feedback. No-op edits (empty / unchanged) are
 * not reported.
 */
export function unpersistableTextEdits(html: string, textEdits: readonly TextEdit[]): SkippedTextEdit[] {
  return applyTextEditsInternal(html, textEdits).skipped;
}

/** Escape a raw string for use inside a double-quoted HTML attribute. */
function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
}

/** Read the element's source `src` by selector, or null when it doesn't resolve. */
function sourceImageSrc(html: string, selector: string): string | null {
  if (typeof DOMParser === "undefined") return null;
  try {
    const doc = new DOMParser().parseFromString(html, "text/html");
    return doc.querySelector(selector)?.getAttribute("src") ?? null;
  } catch {
    return null;
  }
}

/**
 * Build the unique `src="…"` anchor for an original src, trying double- then
 * single-quote forms. Returns the anchor string when exactly one quote form
 * appears exactly once in the source, else null (ambiguous/missing → unsafe).
 */
function uniqueSrcAnchor(html: string, originalSrc: string): string | null {
  const dq = `src="${originalSrc}"`;
  const sq = `src='${originalSrc}'`;
  const dqCount = occurrences(html, dq);
  const sqCount = occurrences(html, sq);
  if (dqCount === 1 && sqCount === 0) return dq;
  if (sqCount === 1 && dqCount === 0) return sq;
  return null;
}

/**
 * Is this image swap safe to persist? Only when the element resolves in the
 * source and its original `src` attribute appears exactly once (so the string
 * replace can't hit the wrong node). JS-generated `<img>` or repeated `src`
 * values stay live-only — the source isn't touched.
 */
export function isPersistableImage(html: string, selector: string): boolean {
  const original = sourceImageSrc(html, selector);
  if (original === null) return false;
  return uniqueSrcAnchor(html, original) !== null;
}

/** One image swap that could not be persisted: its element, and why. */
export interface SkippedImageEdit {
  selector: string;
  /** `not-found`: no element with a `src` at the selector; `ambiguous`: its `src` isn't unique in the source. */
  reason: Extract<PersistabilityReason, "not-found" | "ambiguous">;
}

/**
 * Single source of truth for the image persist pass: patches every swap whose
 * anchor is unique AND records every one it can't, so a swap is never dropped
 * without the caller knowing.
 */
function applyImageEditsInternal(
  html: string,
  imageEdits: readonly ImageEdit[],
): { html: string; skipped: SkippedImageEdit[] } {
  let out = html;
  const skipped: SkippedImageEdit[] = [];
  for (const edit of imageEdits) {
    const original = sourceImageSrc(out, edit.selector);
    if (original === null) {
      skipped.push({ selector: edit.selector, reason: "not-found" });
      continue;
    }
    if (original === edit.value) continue;
    const anchor = uniqueSrcAnchor(out, original);
    if (!anchor) {
      skipped.push({ selector: edit.selector, reason: "ambiguous" });
      continue;
    }
    const replacement = `src="${escapeHtmlAttr(edit.value)}"`;
    out = out.replace(anchor, () => replacement);
  }
  return { html: out, skipped };
}

/**
 * Apply image swaps in place. Each edit's element is resolved in the source by
 * selector to recover its original `src`; the (uniquely-occurring) `src="…"`
 * attribute is then string-replaced with the new reference. Ambiguous / missing
 * anchors are skipped, never guessed. Idempotent against the pristine base.
 */
export function applyImageEditsToSource(html: string, imageEdits: readonly ImageEdit[]): string {
  return applyImageEditsInternal(html, imageEdits).html;
}

/**
 * Apply style, text + image edits to the original source AND report which text
 * and image edits couldn't be persisted — in a SINGLE anchor pass each. The
 * persistence layer needs both the patched document and the skip lists;
 * computing them together guarantees the report matches exactly what was written.
 */
export function applyAllEditsToSourceWithReport(
  html: string,
  edits: readonly StyleEdit[],
  textEdits: readonly TextEdit[],
  imageEdits: readonly ImageEdit[] = [],
): { html: string; skippedText: SkippedTextEdit[]; skippedImages: SkippedImageEdit[] } {
  const styled = applyStyleEditsToSource(html, edits);
  const { html: withText, skipped } = applyTextEditsInternal(styled, textEdits);
  const images = applyImageEditsInternal(withText, imageEdits);
  return { html: images.html, skippedText: skipped, skippedImages: images.skipped };
}

/** Apply style, text + image edits to the original source — the persist entry point. */
export function applyAllEditsToSource(
  html: string,
  edits: readonly StyleEdit[],
  textEdits: readonly TextEdit[],
  imageEdits: readonly ImageEdit[] = [],
): string {
  return applyAllEditsToSourceWithReport(html, edits, textEdits, imageEdits).html;
}

/**
 * Is this selection safe to persist into the source? A nth-of-type selector
 * resolves perfectly on static markup but shifts for JS-generated nodes (spike
 * Q1). We parse the *source* string (pre-JS) and verify the selector resolves
 * and — when the caller passes the rendered text — that the text matches. A
 * miss means the node only exists in the rendered DOM → block the edit.
 *
 * Uses `DOMParser` to read-only query the source; it never reserializes (that
 * stays a string patch). When `DOMParser` is unavailable (non-browser, no test
 * shim) the check can't run, so the result is unverifiable rather than a false
 * block.
 */
export function isPersistableSelection(html: string, selector: string, expectedText?: string): PersistabilityResult {
  if (typeof DOMParser === "undefined") return { persistable: true, reason: "unverifiable" };

  let el: Element | null;
  try {
    const doc = new DOMParser().parseFromString(html, "text/html");
    el = doc.querySelector(selector);
  } catch {
    return { persistable: false, reason: "not-found" };
  }
  if (!el) return { persistable: false, reason: "not-found" };

  if (expectedText !== undefined) {
    const sourceText = (el.textContent ?? "").trim();
    if (sourceText !== expectedText.trim()) return { persistable: false, reason: "text-mismatch" };
  }
  return { persistable: true };
}
