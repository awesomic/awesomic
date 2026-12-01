import type { ImageEdit, StyleEdit, TextEdit } from "./preview-edit-patch";

/** One edit session's changes, as they would be written to the page. */
export interface PreviewEditSet {
  edits: readonly StyleEdit[];
  textEdits: readonly TextEdit[];
  imageEdits: readonly ImageEdit[];
}

export interface RebasedEditSet {
  edits: StyleEdit[];
  textEdits: TextEdit[];
  imageEdits: ImageEdit[];
  /** How many edits were dropped because their element changed or vanished. */
  skipped: number;
}

/** The element a selector resolves to, or null when it resolves to none or isn't valid. */
function resolveSelector(doc: Document, selector: string): Element | null {
  try {
    return doc.querySelector(selector);
  } catch {
    return null;
  }
}

/** Tag + visible text (+ image source) — the non-positional part of element identity. */
function identity(el: Element): string {
  const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
  const src = el.tagName === "IMG" ? (el.getAttribute("src") ?? "") : "";
  return `${el.tagName}|${src}|${text}`;
}

/** An element's tag and every attribute, in source order, encoded so no two distinct ones collide. */
function startTag(el: Element): string {
  return JSON.stringify([el.tagName, Array.from(el.attributes, (attr) => [attr.name, attr.value])]);
}

/**
 * Everything on a page that can decide how an element looks: every `<style>`
 * — the visual editor's own `somic-edits` block included — `<link>`, `<base>`
 * and `<script>` (a script can inject styles), with its attributes and text, in
 * document order. Any difference — a changed value, a reordered rule, a new
 * `media`, another editor's save into `somic-edits` (whose `font` shorthand or
 * broader selector can restyle an edited property from another slot) — means
 * the cascade may have changed.
 */
function styleSources(doc: Document): string {
  const sources = Array.from(doc.querySelectorAll("style, link, base, script")).map((el) => [
    startTag(el),
    el.textContent ?? "",
  ]);
  return JSON.stringify(sources);
}

/**
 * Everything a selector can match an element by: the element with all it
 * contains (`:empty`, `:has()` on its descendants), and for it and each
 * ancestor its own tag and attributes and those of its siblings (and whether
 * each is empty), in order — what attribute selectors, `+`, `~`, `:empty` and
 * `:nth-child()` and friends read.
 * `:has()` reaching into other subtrees is handled by the caller; direction
 * (`:dir()`) by `directionContext`.
 */
function selectorContext(el: Element): string {
  const parts = [el.outerHTML];
  for (let node: Element | null = el; node; node = node.parentElement) {
    const self = node;
    const siblings = self.parentElement ? Array.from(self.parentElement.children) : [self];
    parts.push(
      // `:empty` as CSS reads it: a comment alone leaves an element empty.
      JSON.stringify(siblings.map((sibling) => [sibling === self, startTag(sibling), sibling.matches(":empty")])),
    );
  }
  return JSON.stringify(parts);
}

/** Whether an element takes its direction (`:dir()`) from its own text. */
function setsDirectionByText(el: Element): boolean {
  return el.tagName === "BDI" || (el.getAttribute("dir") ?? "").toLowerCase() === "auto";
}

/** The text of the element and each ancestor, `<html>` included, whose text sets the direction `:dir()` reads. */
function directionText(el: Element): string {
  const texts: string[] = [];
  for (let node: Element | null = el; node; node = node.parentElement) {
    if (setsDirectionByText(node)) texts.push(node.textContent ?? "");
  }
  return JSON.stringify(texts);
}

/**
 * Everything that sets a direction `:dir()` can read for the element: the
 * text of it and each ancestor, and of each of their siblings (`+`, `~`), that
 * takes its direction from its text. Style edits only: a direction never
 * changes which element a selector's path points at.
 */
function directionContext(el: Element): string {
  const parts = [directionText(el)];
  for (let node: Element | null = el; node; node = node.parentElement) {
    const siblings = node.parentElement ? Array.from(node.parentElement.children) : [node];
    parts.push(JSON.stringify(siblings.map((sibling) => (setsDirectionByText(sibling) ? sibling.textContent : null))));
  }
  return JSON.stringify(parts);
}

/**
 * Whether the page's CSS can use `:has()`, which matches an element by others
 * anywhere in the page: an inline `:has(`, or CSS this check can't read — a
 * linked or `@import`ed sheet, or a script, which can build styles.
 */
function mayUseHas(doc: Document): boolean {
  const styles = Array.from(doc.querySelectorAll("style"), (el) => el.textContent ?? "").join("\n");
  if (/:has\(|@import/i.test(styles) || doc.querySelector("script") !== null) return true;
  return Array.from(doc.querySelectorAll("link")).some((link) =>
    (link.getAttribute("rel") ?? "").toLowerCase().split(/\s+/).includes("stylesheet"),
  );
}

/**
 * Everything in `<body>` a selector can see: each element's tag, attributes
 * and `:empty`, nested as on the page. Text only where it sets the direction
 * `:dir()` reads (`dir="auto"`, `<bdi>`); elsewhere no selector reads it, so a
 * rewritten sentence never counts as a change a `:has()` rule could see.
 */
function bodyShape(doc: Document): string {
  const shape = (el: Element): unknown => [
    startTag(el),
    el.matches(":empty"),
    setsDirectionByText(el) ? (el.textContent ?? "") : null,
    Array.from(el.children, (child) => shape(child)),
  ];
  return JSON.stringify([directionText(doc.documentElement), doc.body ? shape(doc.body) : null]);
}

/**
 * One parsed page, with what the rebase asks of it computed once: each
 * selector's context and lineage, and how many elements share an identity
 * (counted over that element's tag only, once per tag).
 */
function pageIndex(doc: Document) {
  const contexts = new Map<string, string | null>();
  const directions = new Map<string, string | null>();
  const lineages = new Map<string, string | null>();
  const identityCounts = new Map<string, Map<string, number>>();
  return {
    context(selector: string): string | null {
      let context = contexts.get(selector);
      if (context === undefined) {
        const el = resolveSelector(doc, selector);
        context = el ? selectorContext(el) : null;
        contexts.set(selector, context);
      }
      return context;
    },
    direction(selector: string): string | null {
      let direction = directions.get(selector);
      if (direction === undefined) {
        const el = resolveSelector(doc, selector);
        direction = el ? directionContext(el) : null;
        directions.set(selector, direction);
      }
      return direction;
    },
    /**
     * The markup of each ancestor of the selector's element below `<body>`, so
     * two identical elements in sections that traded places are told apart by
     * everything their sections hold.
     */
    lineage(selector: string): string | null {
      let lineage = lineages.get(selector);
      if (lineage === undefined) {
        const el = resolveSelector(doc, selector);
        lineage = null;
        if (el) {
          const chain: string[] = [];
          for (let node = el.parentElement; node && node !== doc.body && node !== doc.documentElement; ) {
            chain.push(node.outerHTML);
            node = node.parentElement;
          }
          lineage = JSON.stringify(chain);
        }
        lineages.set(selector, lineage);
      }
      return lineage;
    },
    /** The identity of the selector's element when no other element on the page shares it, else null. */
    uniqueIdentity(selector: string): string | null {
      const el = resolveSelector(doc, selector);
      if (!el) return null;
      let counts = identityCounts.get(el.tagName);
      if (!counts) {
        counts = new Map();
        for (const candidate of Array.from(doc.getElementsByTagName(el.tagName))) {
          const value = identity(candidate);
          counts.set(value, (counts.get(value) ?? 0) + 1);
        }
        identityCounts.set(el.tagName, counts);
      }
      const value = identity(el);
      return counts.get(value) === 1 ? value : null;
    },
  };
}

/**
 * Carry an edit session over to a page that changed while it was open (the
 * agent, or another member, wrote the file mid-session).
 *
 * Edits address elements by position (`nth-of-type` path), so after someone
 * else changes the page a selector can point at a different element. An edit is
 * kept only when its selector provably resolves to the same element in the page
 * as it was when editing started and the page as it is now: either nothing on
 * the path to it moved and neither it nor any ancestor below `<body>` changed
 * (`selectorContext` and the ancestors' markup are identical — a repeated
 * element, like a second identical nav item, stays editable while the page
 * changes elsewhere, but not once its section traded places with another), or
 * it is the one element on both pages with its tag, visible text and (for
 * images) source. A style edit is also kept only
 * when nothing could have restyled the element since the session's base: the
 * page's style sources (`styleSources`, the visual editor's own block included)
 * are identical, and so is everything a selector could match the element by
 * (`selectorContext`; the shape of the whole body when the page's CSS may use
 * `:has()`, which a linked sheet or a script always may). This is
 * deliberately coarse: it drops edits a change didn't actually reach rather than
 * ever keeping one it did.
 * Everything dropped is counted, so the caller can say how many changes didn't
 * make it instead of styling the wrong element or overwriting someone else's
 * style. Without a DOM parser nothing can be checked, so nothing is kept.
 */
export function rebaseEditsOntoChangedSource(base: string, fresh: string, set: PreviewEditSet): RebasedEditSet {
  const total = set.edits.length + set.textEdits.length + set.imageEdits.length;
  if (typeof DOMParser === "undefined") return { edits: [], textEdits: [], imageEdits: [], skipped: total };
  const parser = new DOMParser();
  const baseDoc = parser.parseFromString(base, "text/html");
  const freshDoc = parser.parseFromString(fresh, "text/html");
  const before = pageIndex(baseDoc);
  const after = pageIndex(freshDoc);
  const contextUnchanged = (selector: string): boolean => {
    const context = before.context(selector);
    return context !== null && context === after.context(selector);
  };
  const sameElement = (selector: string): boolean => {
    const lineage = before.lineage(selector);
    if (contextUnchanged(selector) && lineage !== null && lineage === after.lineage(selector)) return true;
    const identity = before.uniqueIdentity(selector);
    return identity !== null && identity === after.uniqueIdentity(selector);
  };
  const cascadeChanged =
    styleSources(baseDoc) !== styleSources(freshDoc) ||
    (mayUseHas(baseDoc) && bodyShape(baseDoc) !== bodyShape(freshDoc));
  const edits = set.edits.filter(
    (edit) =>
      !cascadeChanged &&
      contextUnchanged(edit.selector) &&
      before.direction(edit.selector) === after.direction(edit.selector) &&
      sameElement(edit.selector),
  );
  const textEdits = set.textEdits.filter((e) => sameElement(e.selector));
  const imageEdits = set.imageEdits.filter((e) => sameElement(e.selector));
  return { edits, textEdits, imageEdits, skipped: total - edits.length - textEdits.length - imageEdits.length };
}
