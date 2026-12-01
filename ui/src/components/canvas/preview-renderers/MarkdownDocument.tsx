import DOMPurify from "dompurify";
import { Marked } from "marked";
import { type KeyboardEvent, type MouseEvent, type ReactElement, useEffect, useMemo, useRef, useState } from "react";
import { MARKDOWN_TABLE_SCROLL_CLASS } from "../../../lib/markdown";
import { markdownMediaKind } from "../../../lib/markdown-image-ref";
import type { ProjectLinkRef } from "../../../lib/project-html-asset-ref";
import { MarkdownCommentLayer, type PreviewCommentConfig } from "../../comments/MarkdownCommentLayer";
import { useImageGallery } from "../../shared/image-gallery";
import type { ImageViewerItem } from "../../shared/image-viewer-modal";
import { cn } from "../../ui/cn";

/**
 * Maps an image or video reference exactly as the Markdown wrote it (`images/hero.png`,
 * `../shots/a%20b.png`, `clips/demo.mp4`) to a URL the app may load, or `null` to leave it out.
 * Only a caller that can prove the reference names one of the project's own
 * files returns a URL.
 */
export type MarkdownImageResolver = (reference: string) => string | null;

/**
 * Opens the project files and folders the document links to. `resolve` maps a link
 * exactly as the Markdown wrote it (`pipeline.md`, `leads/`) to the project path it
 * names, or `null` to leave the link inert; `open` acts on a resolved link.
 */
export interface MarkdownLinkHandler {
  resolve: (reference: string) => ProjectLinkRef | null;
  open: (target: ProjectLinkRef) => void;
}

export interface MarkdownDocumentProps {
  source: string;
  className?: string;
  /** Shows the project's own images; without it every image stays a placeholder. */
  resolveImage?: MarkdownImageResolver | undefined;
  /** Opens linked project files and folders; without it those links stay inert. */
  links?: MarkdownLinkHandler | undefined;
  /** Comments on passages of the document; without it the document takes none. */
  comments?: PreviewCommentConfig | undefined;
}

/** Carries a Markdown image's reference past sanitizing without ever being a live `src`. */
const IMAGE_REF_ATTR = "data-markdown-image-ref";
/** The file name a resolved image shows in the viewer; its URL may end in an opaque id. */
const IMAGE_NAME_ATTR = "data-markdown-image-name";

/** The URL and kind of a media file an inline `code` path names; the code opens it in the viewer. */
const MEDIA_URL_ATTR = "data-markdown-media-url";
const MEDIA_KIND_ATTR = "data-markdown-media-kind";

/**
 * What opens the viewer: resolved images that are not a link's content, and inline
 * `code` paths naming one of the project's images or videos.
 */
const VIEWER_IMAGE_SELECTOR = `[${IMAGE_NAME_ATTR}]`;

/** The project path an in-app link opens, and whether it names a folder; written only after sanitizing. */
const LINK_PATH_ATTR = "data-markdown-link-path";
const LINK_FOLDER_ATTR = "data-markdown-link-folder";
/** The slug a `#section` link names on its heading. A data attribute, not an `id`, so it never clashes with the app's own ids. */
const HEADING_ANCHOR_ATTR = "data-markdown-anchor";

/** GitHub's heading slug: lower case, punctuation dropped, each space a hyphen. */
function headingSlug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

function imageName(reference: string): string {
  return decodeURIComponentSafe(reference.split(/[?#]/)[0]?.split("/").pop() ?? "");
}

function escapeAttribute(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// A Markdown image is written as an inert reference attribute, never `src`, so no
// browser fetch can start before the reference is resolved below. Its alt is the
// plain text of the label, as marked's own image renderer computes it.
const markdown = new Marked({
  renderer: {
    image({ href, text, tokens }) {
      const alt = tokens ? this.parser.parseInline(tokens, this.parser.textRenderer) : text;
      return `<img ${IMAGE_REF_ATTR}="${escapeAttribute(href)}" alt="${escapeAttribute(alt)}">`;
    },
  },
});

/**
 * Keep the existing marked -> DOMPurify boundary, then harden navigation in a
 * detached, inert tree before mounting it. An image shows only when
 * `resolveImage` maps its reference to one of the project's own files; every
 * other image — a remote beacon, a path outside the project, raw HTML
 * `<img src>` — becomes a placeholder. An image inside a link stays the link's
 * content and does not open the viewer.
 */
export async function renderSanitizedMarkdown(
  source: string,
  ownerDocument: Document = document,
  resolveImage?: MarkdownImageResolver,
  resolveLink?: MarkdownLinkHandler["resolve"],
): Promise<string> {
  const rawHtml = await markdown.parse(source);
  const safeHtml = DOMPurify.sanitize(rawHtml, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: [
      "script",
      "style",
      "svg",
      "math",
      "form",
      "input",
      "button",
      "textarea",
      "select",
      "option",
      "optgroup",
      "fieldset",
      "legend",
    ],
    FORBID_ATTR: [
      "onerror",
      "onload",
      "onclick",
      "onmouseover",
      "src",
      "srcset",
      "style",
      "background",
      "poster",
      "action",
      "formaction",
      "method",
      "enctype",
      "form",
    ],
    ALLOW_DATA_ATTR: false,
    ADD_ATTR: [IMAGE_REF_ATTR],
  });
  // A document with no browsing context never fetches: raw HTML `<img src>` that
  // survives sanitizing is parsed here without loading before it is replaced.
  const inertDocument = ownerDocument.implementation?.createHTMLDocument?.("") ?? ownerDocument;
  const container = inertDocument.createElement("div");
  container.innerHTML = safeHtml;

  for (const image of Array.from(container.querySelectorAll("img"))) {
    const alt = image.getAttribute("alt") ?? "";
    const reference = image.getAttribute(IMAGE_REF_ATTR);
    const url = reference && resolveImage ? resolveImage(reference) : null;
    if (url && markdownMediaKind(reference ?? "") === "video") {
      // A video plays where the Markdown put it, with the browser's own controls and full screen.
      const video = inertDocument.createElement("video");
      video.setAttribute("src", url);
      video.setAttribute("controls", "");
      video.setAttribute("playsinline", "");
      video.setAttribute("preload", "metadata");
      video.setAttribute("aria-label", alt || imageName(reference ?? "") || "Video");
      image.replaceWith(video);
      continue;
    }
    if (url) {
      const resolved = inertDocument.createElement("img");
      resolved.setAttribute("src", url);
      resolved.setAttribute("alt", alt);
      resolved.setAttribute("loading", "lazy");
      resolved.setAttribute("decoding", "async");
      // Each image opens the full-screen viewer, by keyboard as well as by pointer —
      // except one inside a link, where a click belongs to the link.
      if (!image.closest("a")) {
        resolved.setAttribute(IMAGE_NAME_ATTR, imageName(reference ?? ""));
        resolved.setAttribute("tabindex", "0");
        resolved.setAttribute("role", "button");
        resolved.setAttribute("aria-label", `Open ${alt || "image"} full screen`);
      }
      image.replaceWith(resolved);
      continue;
    }
    const placeholder = inertDocument.createElement("span");
    placeholder.className = "text-muted-foreground";
    placeholder.textContent = `Image omitted${alt ? `: ${alt}` : ""}`;
    image.replaceWith(placeholder);
  }

  // A path written as inline code (`thread-media/01.gif`) that names one of the
  // project's images or videos opens it in the viewer, as an embedded image does.
  for (const code of Array.from(container.querySelectorAll("code"))) {
    if (code.closest("pre, a")) continue;
    const reference = code.textContent?.trim() ?? "";
    if (!reference || /\s/.test(reference)) continue;
    const kind = markdownMediaKind(reference);
    const url = kind && resolveImage ? resolveImage(reference) : null;
    if (!kind || !url) continue;
    const name = imageName(reference);
    code.setAttribute(IMAGE_NAME_ATTR, name);
    code.setAttribute(MEDIA_URL_ATTR, url);
    code.setAttribute(MEDIA_KIND_ATTR, kind);
    code.setAttribute("tabindex", "0");
    code.setAttribute("role", "button");
    code.setAttribute("aria-label", `Open ${name} full screen`);
  }

  // Same scroll region as chat Markdown: a wide table scrolls sideways instead
  // of crushing its columns to a few letters on a phone.
  for (const table of Array.from(container.querySelectorAll("table"))) {
    const scroll = ownerDocument.createElement("div");
    scroll.className = MARKDOWN_TABLE_SCROLL_CLASS;
    scroll.setAttribute("tabindex", "0");
    scroll.setAttribute("role", "region");
    scroll.setAttribute("aria-label", "Table");
    table.replaceWith(scroll);
    scroll.append(table);
  }

  // Each heading carries the slug a `#section` link scrolls to; a repeated heading
  // gets the next free `-1`, `-2`, as on GitHub, so every heading stays reachable.
  const usedSlugs = new Set<string>();
  for (const heading of Array.from(container.querySelectorAll("h1, h2, h3, h4, h5, h6"))) {
    const slug = headingSlug(heading.textContent ?? "");
    if (!slug) continue;
    let unique = slug;
    for (let suffix = 1; usedSlugs.has(unique); suffix += 1) unique = `${slug}-${suffix}`;
    usedSlugs.add(unique);
    heading.setAttribute(HEADING_ANCHOR_ATTR, unique);
  }

  // A web link opens in a new tab and a mail link keeps its address. A link to one of
  // the project's own files or folders loses its `href`, so the browser never
  // navigates the app to it, and opens in the app instead. Any other link becomes
  // plain text, so nothing looks clickable that does nothing.
  for (const anchor of Array.from(container.querySelectorAll("a"))) {
    anchor.removeAttribute(LINK_PATH_ATTR);
    anchor.removeAttribute(LINK_FOLDER_ATTR);
    const href = anchor.getAttribute("href") ?? "";
    if (/^https?:\/\//i.test(href)) {
      anchor.setAttribute("target", "_blank");
      anchor.setAttribute("rel", "noreferrer noopener");
      continue;
    }
    if (href.startsWith("#") || /^mailto:/i.test(href)) {
      anchor.removeAttribute("target");
      continue;
    }
    const target = resolveLink?.(href);
    if (!target) {
      const text = inertDocument.createElement("span");
      text.append(...Array.from(anchor.childNodes));
      anchor.replaceWith(text);
      continue;
    }
    anchor.removeAttribute("href");
    anchor.removeAttribute("target");
    anchor.removeAttribute("rel");
    anchor.setAttribute(LINK_PATH_ATTR, target.path);
    if (target.folder) anchor.setAttribute(LINK_FOLDER_ATTR, "");
    anchor.setAttribute("role", "link");
    anchor.setAttribute("tabindex", "0");
    anchor.className = "cursor-pointer";
  }

  return container.innerHTML;
}

export function MarkdownDocument({
  source,
  className,
  resolveImage,
  links,
  comments,
}: MarkdownDocumentProps): ReactElement {
  const [previewHtml, setPreviewHtml] = useState<string | null>(null);
  const articleRef = useRef<HTMLElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const renderedSourceRef = useRef<string | null>(null);
  // Only the resolver decides the HTML; the opener is read at click time, so a host
  // whose opener changes on every chat update does not re-render the document.
  const resolveLink = links?.resolve;
  const openLinkRef = useRef(links?.open);
  openLinkRef.current = links?.open;

  useEffect(() => {
    if (source.length === 0) {
      renderedSourceRef.current = null;
      setPreviewHtml(null);
      return;
    }
    let cancelled = false;
    // New text shows the loading state; a new resolver alone (the project's files
    // changed) swaps the HTML in place, so the reader keeps their scroll position.
    if (renderedSourceRef.current !== source) setPreviewHtml(null);
    void renderSanitizedMarkdown(source, document, resolveImage, resolveLink).then((html) => {
      if (cancelled) return;
      renderedSourceRef.current = source;
      setPreviewHtml(html);
    });
    return () => {
      cancelled = true;
    };
  }, [resolveImage, resolveLink, source]);

  const images = useMemo(() => markdownImageItems(previewHtml), [previewHtml]);
  // One object per rendered HTML: React rewrites `innerHTML` whenever this object is
  // new, and a rewrite on the press that focuses the pane detaches the link being
  // clicked, so the click never arrives.
  const articleHtml = useMemo(() => ({ __html: previewHtml ?? "" }), [previewHtml]);
  const gallery = useImageGallery(images, articleRef);

  // The article is sanitized HTML, so its images open the viewer through one delegated handler.
  const openImageAt = (target: EventTarget): boolean => {
    if (!(target instanceof HTMLElement) || !target.matches(VIEWER_IMAGE_SELECTOR) || !articleRef.current) return false;
    const item = images[Array.from(articleRef.current.querySelectorAll(VIEWER_IMAGE_SELECTOR)).indexOf(target)];
    if (!item) return false;
    gallery.open(item.id);
    return true;
  };
  // Links follow the same delegation: a project link opens in the app, a `#section`
  // link scrolls this document to its heading without touching the app's address.
  const followLinkAt = (target: EventTarget): boolean => {
    if (!(target instanceof HTMLElement) || !articleRef.current) return false;
    const anchor = target.closest("a");
    if (!anchor || !articleRef.current.contains(anchor)) return false;
    const path = anchor.getAttribute(LINK_PATH_ATTR);
    if (path) {
      openLinkRef.current?.({ path, folder: anchor.hasAttribute(LINK_FOLDER_ATTR) });
      return true;
    }
    const href = anchor.getAttribute("href") ?? "";
    if (!href.startsWith("#")) return false;
    const slug = headingSlug(decodeURIComponentSafe(href.slice(1)));
    const heading = Array.from(articleRef.current.querySelectorAll(`[${HEADING_ANCHOR_ATTR}]`)).find(
      (element) => element.getAttribute(HEADING_ANCHOR_ATTR) === slug,
    );
    heading?.scrollIntoView({ block: "start", behavior: "smooth" });
    return true;
  };
  const onArticleClick = (event: MouseEvent<HTMLElement>) => {
    if (followLinkAt(event.target)) {
      event.preventDefault();
      return;
    }
    openImageAt(event.target);
  };
  const onArticleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    // A real `href` link already follows Enter as a click; only the in-app links need the key.
    if (
      event.key === "Enter" &&
      event.target instanceof HTMLElement &&
      event.target.hasAttribute(LINK_PATH_ATTR) &&
      followLinkAt(event.target)
    ) {
      event.preventDefault();
      return;
    }
    if ((event.key === "Enter" || event.key === " ") && openImageAt(event.target)) event.preventDefault();
  };

  return (
    <div
      ref={scrollRef}
      // A commentable document keeps a gutter on the right for its pins.
      className={cn("relative min-h-0 flex-1 overflow-auto p-6", comments && "pr-10", className)}
    >
      {source.length === 0 ? (
        <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
          This Markdown file is empty.
        </div>
      ) : previewHtml === null ? (
        <div className="flex h-full items-center justify-center text-xs text-muted-foreground">Rendering preview…</div>
      ) : (
        <article
          ref={articleRef}
          className="prose-markdown-render"
          onClick={onArticleClick}
          onKeyDown={onArticleKeyDown}
          // biome-ignore lint/security/noDangerouslySetInnerHtml: marked output is sanitized and hardened above.
          dangerouslySetInnerHTML={articleHtml}
        />
      )}
      {/* Stays mounted while a new version renders, so a comment being written keeps its text. */}
      {comments ? (
        <MarkdownCommentLayer
          config={comments}
          articleRef={articleRef}
          scrollRef={scrollRef}
          // A loaded empty document is a render with no text: every passage on it is gone.
          renderedHtml={source.length === 0 ? "" : previewHtml}
        />
      ) : null}
      {gallery.viewer}
    </div>
  );
}

/** The resolved images of rendered preview HTML, in document order, as viewer items. */
function markdownImageItems(html: string | null): ImageViewerItem[] {
  if (!html || typeof document === "undefined") return [];
  // Template content is inert: reading the HTML here never fetches an image.
  const template = document.createElement("template");
  template.innerHTML = html;
  return Array.from(template.content.querySelectorAll(VIEWER_IMAGE_SELECTOR)).map((image, index) => {
    const url = image.getAttribute("src") ?? image.getAttribute(MEDIA_URL_ATTR) ?? "";
    const kind = image.getAttribute(MEDIA_KIND_ATTR) === "video" ? ("video" as const) : ("image" as const);
    const alt = image.getAttribute("alt") ?? "";
    const name = image.getAttribute(IMAGE_NAME_ATTR) || `Image ${index + 1}`;
    return { id: `markdown-image-${index}`, url, name, alt: alt || name, openInNewTabUrl: url, kind };
  });
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
