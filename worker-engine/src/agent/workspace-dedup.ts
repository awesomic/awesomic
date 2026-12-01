import { createHash } from "node:crypto";
import { parseHTML } from "linkedom";

const PREFORMATTED_TAGS = new Set(["PRE", "TEXTAREA", "SCRIPT", "STYLE"]);
const NODE_ELEMENT = 1;
const NODE_TEXT = 3;
const NODE_COMMENT = 8;

export function isHtmlFile(relPath: string, mimeType: string): boolean {
  if (mimeType === "text/html") return true;
  const lower = relPath.toLowerCase();
  return lower.endsWith(".html") || lower.endsWith(".htm");
}

/**
 * Canonical form of an HTML document for change-detection. Drops comments and
 * collapses each text node's whitespace RUNS to a single space (outside
 * preformatted elements) — exactly what the browser does at render time. It
 * never merges two documents that render differently: whitespace-only nodes are
 * collapsed to " " but kept (so `<span>A</span> <span>B</span>` stays distinct
 * from `<span>A</span><span>B</span>`), and comments never render. So a real
 * visual change always survives, while re-emissions that differ only in the
 * AMOUNT of whitespace or in comments hash identically. Falls back to the raw
 * text if parsing fails.
 *
 * Note: attribute re-ordering and non-deterministic auto-generated id churn are
 * deliberately NOT normalized here — doing so safely needs a custom serializer
 * (linkedom does not honor attribute re-insertion order and leaves `>` unescaped
 * inside attribute values) and, for auto-ids, a calibrated pattern from real
 * generated output. Both fail safe (an extra version), never a missed change.
 */
export function normalizeHtmlForDedup(html: string): string {
  try {
    const { document } = parseHTML(html);
    normalizeNode(document, false);
    return document.toString();
  } catch {
    return html;
  }
}

interface DomNode {
  nodeType: number;
  tagName?: string;
  textContent?: string | null;
  childNodes?: ArrayLike<DomNode>;
  remove?: () => void;
}

function normalizeNode(node: DomNode, inPreformatted: boolean): void {
  const children = Array.from(node.childNodes ?? []);
  for (const child of children) {
    if (child.nodeType === NODE_COMMENT) {
      child.remove?.();
      continue;
    }
    if (child.nodeType === NODE_TEXT) {
      // Collapse whitespace RUNS to a single space — matching the browser's
      // render-time whitespace model. Whitespace-only nodes become " " but are
      // NOT removed, so inline spacing (a space between adjacent inline elements)
      // is preserved and never merged away.
      if (!inPreformatted && typeof child.textContent === "string") {
        child.textContent = child.textContent.replace(/\s+/g, " ");
      }
      continue;
    }
    if (child.nodeType === NODE_ELEMENT) {
      const tag = (child.tagName ?? "").toUpperCase();
      normalizeNode(child, inPreformatted || PREFORMATTED_TAGS.has(tag));
    }
  }
}

/**
 * Dedup hash used to decide whether a synced file is a real change. HTML is
 * hashed over its canonical form ([[normalizeHtmlForDedup]]); every other file
 * type is hashed over its raw bytes.
 */
export function computeDedupHash(relPath: string, mimeType: string, bytes: Uint8Array): string {
  if (isHtmlFile(relPath, mimeType)) {
    const text = new TextDecoder().decode(bytes);
    return createHash("sha256").update(normalizeHtmlForDedup(text)).digest("hex");
  }
  return createHash("sha256").update(bytes).digest("hex");
}
