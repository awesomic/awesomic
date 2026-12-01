/**
 * DOM element selector for comment targeting.
 *
 * Captures the actual element under a click inside the preview iframe,
 * then builds a human-readable CSS-like selector for `node_id`.
 */

/** Tailwind utility prefixes to filter out of class lists */
const TAILWIND_PREFIXES = [
  "bg-",
  "text-",
  "p-",
  "px-",
  "py-",
  "pt-",
  "pb-",
  "pl-",
  "pr-",
  "m-",
  "mx-",
  "my-",
  "mt-",
  "mb-",
  "ml-",
  "mr-",
  "w-",
  "h-",
  "min-",
  "max-",
  "flex",
  "grid",
  "gap-",
  "space-",
  "border",
  "rounded",
  "shadow",
  "font-",
  "leading-",
  "tracking-",
  "opacity-",
  "z-",
  "overflow-",
  "absolute",
  "relative",
  "fixed",
  "sticky",
  "inset-",
  "top-",
  "right-",
  "bottom-",
  "left-",
  "hidden",
  "block",
  "inline",
  "table",
  "transition",
  "duration-",
  "ease-",
  "delay-",
  "cursor-",
  "select-",
  "pointer-events-",
  "sr-only",
  "not-sr-only",
  "animate-",
  "transform",
  "scale-",
  "rotate-",
  "translate-",
  "col-",
  "row-",
  "auto-",
  "place-",
  "items-",
  "justify-",
  "self-",
  "object-",
  "aspect-",
  "sm:",
  "md:",
  "lg:",
  "xl:",
  "2xl:",
  "hover:",
  "focus:",
  "active:",
  "group-",
  "dark:",
  "print:",
];

/** Tags that are meaningless containers (no semantic value on their own) */
const GENERIC_TAGS = new Set(["div", "span"]);

function isTailwindClass(cls: string): boolean {
  return TAILWIND_PREFIXES.some((p) => cls.startsWith(p)) || /^-?[a-z]+-\d/.test(cls) || /^\d/.test(cls);
}

function getSemanticClasses(el: Element): string[] {
  return Array.from(el.classList).filter((cls) => !isTailwindClass(cls));
}

function getTextSnippet(el: Element): string {
  let text = "";
  for (const node of el.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) {
      text += node.textContent ?? "";
    }
  }
  text = text.trim();
  if (!text) {
    text = (el.textContent ?? "").trim();
  }
  if (text.length > 80) {
    text = `${text.slice(0, 77)}...`;
  }
  return text;
}

/**
 * Walk up from element to find the nearest "meaningful" element.
 */
function findMeaningfulElement(el: Element): Element {
  let current: Element | null = el;
  while (current && current !== current.ownerDocument?.body) {
    if (current.id) return current;
    if (!GENERIC_TAGS.has(current.tagName.toLowerCase())) return current;
    if (getSemanticClasses(current).length > 0) return current;
    if (getTextSnippet(current)) return current;
    current = current.parentElement;
  }
  return el;
}

function buildSegment(el: Element): string {
  const tag = el.tagName.toLowerCase();
  if (el.id) return `${tag}#${el.id}`;
  const semantic = getSemanticClasses(el);
  if (semantic.length > 0) {
    return `${tag}.${semantic.slice(0, 2).join(".")}`;
  }
  return tag;
}

export function buildSelector(element: Element): string {
  const selector = buildStructuralSelector(element);
  const text = getTextSnippet(element);
  return text ? `${selector} | text:"${text}"` : selector;
}

/**
 * Pure structural selector — no text suffix. Used by the text-edit feature
 * where the selector is the element's identity across an edit round-trip
 * (including the text-change that would invalidate a text-suffix selector).
 */
export function buildStructuralSelector(element: Element): string {
  const segments: string[] = [];
  let current: Element | null = element;
  const body = element.ownerDocument?.body;

  while (current && current !== body) {
    segments.unshift(buildSegment(current));
    if (current.id) break;
    current = current.parentElement;
  }

  if (segments.length > 4) {
    segments.splice(0, segments.length - 4);
  }

  return segments.join(" > ");
}

export function getElementFromIframe(
  iframe: HTMLIFrameElement,
  clientX: number,
  clientY: number,
  zoom = 1,
): Element | null {
  const doc = iframe.contentDocument;
  if (!doc) return null;

  const iframeRect = iframe.getBoundingClientRect();
  // Divide by zoom to convert screen pixels → iframe CSS pixels
  const x = (clientX - iframeRect.left) / zoom;
  const y = (clientY - iframeRect.top) / zoom;

  const el = doc.elementFromPoint(x, y);
  if (!el || el === doc.body || el === doc.documentElement) return null;
  return findMeaningfulElement(el);
}

export function getNodeIdFromClick(
  iframe: HTMLIFrameElement,
  clientX: number,
  clientY: number,
  zoom = 1,
): string | null {
  const el = getElementFromIframe(iframe, clientX, clientY, zoom);
  if (!el) return null;
  return buildSelector(el);
}

export function getElementLabel(nodeId: string): string {
  const textMatch = nodeId.match(/\| text:"(.+)"$/);
  const text = textMatch?.[1] ?? "";
  const selectorPart = nodeId.split("|")[0]?.trim() ?? "";
  const lastSegment = selectorPart.split(">").pop()?.trim() ?? selectorPart;
  const tag = lastSegment.replace(/[.#].*/, "");

  if (text) {
    const shortText = text.length > 30 ? `${text.slice(0, 27)}...` : text;
    return `${tag} "${shortText}"`;
  }
  return lastSegment;
}
