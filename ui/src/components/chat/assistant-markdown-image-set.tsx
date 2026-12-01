import { createElement, type ReactNode } from "react";
import { workspacePathCandidates } from "../../lib/workspace-link";
import { ChatImageGrid, chatImageLayoutFor, isChatVideo } from "./chat-image";
import { WorkspaceImagePreviewCard } from "./WorkspaceImagePreviewCard";

/** The part of an assistant reply's render context that embedded images read and record. */
export interface MarkdownImageSetContext {
  sessionId: string | null;
  /** Images the reply's own rich imagegen card shows; an embed of one stays a link instead of a second copy. */
  richImagePaths?: ReadonlySet<string>;
  /** Images this reply embeds inline; no fallback card repeats them. */
  inlineImagePaths?: Set<string>;
}

/** The project path an embedded image shows inline from, or null when it stays text or a link. */
export function inlineMarkdownImagePath(node: Element, ctx: MarkdownImageSetContext): string | null {
  const src = node.getAttribute("src") ?? "";
  if (!ctx.sessionId || node.parentElement?.closest("a") || /^https?:\/\//i.test(src)) return null;
  const path = workspacePathCandidates(src)[0];
  if (!path || ctx.richImagePaths?.has(path)) return null;
  return path;
}

/**
 * A paragraph that is only embedded images — one per line in the reply — shows
 * them as one set: a lone image keeps its shape, several become a gallery grid.
 * Returns null when the paragraph also holds text or an image that cannot show
 * inline (a web image, one inside a link, one the reply's generated-image card
 * already shows), so it renders as ordinary prose: each project image still
 * shows inline, and the others keep their link or text.
 */
export function renderMarkdownImageParagraph(node: Element, key: string, ctx: MarkdownImageSetContext): ReactNode {
  const sessionId = ctx.sessionId;
  if (!sessionId) return null;
  const images: { path: string; alt: string }[] = [];
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE && (child.textContent ?? "").trim() === "") continue;
    if (!(child instanceof Element)) return null;
    const tag = child.tagName.toLowerCase();
    if (tag === "br") continue;
    if (tag !== "img") return null;
    const path = inlineMarkdownImagePath(child, ctx);
    // A video plays inline on its own, never as a gallery tile.
    if (!path || isChatVideo(path)) return null;
    images.push({ path, alt: child.getAttribute("alt") ?? "" });
  }
  if (images.length === 0) return null;

  const layout = chatImageLayoutFor(images.length);
  const cards = images.map(({ path, alt }, index) => {
    ctx.inlineImagePaths?.add(path);
    return createElement(WorkspaceImagePreviewCard, { key: `${key}-${index}`, sessionId, path, alt, layout });
  });
  return createElement(ChatImageGrid, { key, count: images.length, className: "my-3" }, cards);
}
