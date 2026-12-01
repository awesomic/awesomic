/**
 * Links inside a sandboxed HTML preview. The frame may run scripts but may not
 * open popups or navigate the app, and the URL pass turns every link to another
 * project file into `#` so no session URL ever reaches the frame. So a click is
 * relayed instead: the frame reports the link exactly as the page wrote it, and
 * the app decides what it may open.
 *
 * The frame runs agent-authored scripts, so a relayed message is untrusted: the
 * app (`usePreviewLinkRelay`) takes one only from its own frame while that frame
 * holds focus during a gesture, at most one per second, and re-resolves the
 * reference against the page's own path (an escape is refused). A web address is
 * only offered: the person opens it from the app's own prompt, because focus and
 * activation cannot prove the click was on the link (WebKit lets a page script
 * move focus into its frame while the person clicks elsewhere).
 */
import { isProjectLinkReference } from "./project-html-asset-ref";

/** The path of a project link as the page wrote it, kept past the URL pass that empties its `href`. */
export const PREVIEW_LINK_REF_ATTRIBUTE = "data-somic-link-ref";
export const PREVIEW_OPEN_LINK_MESSAGE_TYPE = "somic:preview-open-link";
export const PREVIEW_OPEN_URL_MESSAGE_TYPE = "somic:preview-open-url";

export type PreviewLinkMessage = { kind: "project"; reference: string } | { kind: "web"; url: string };

/** Longest reference or address a relayed message may carry. */
const MAX_RELAYED_LINK_LENGTH = 2048;

/**
 * Marks each link to another project file with the path it names, as written.
 * Runs before the URL pass, and drops any marker the page wrote itself, so the
 * marker only ever carries the page's real `href`. The query and fragment stay
 * behind: opening a file needs only its path, and a query may carry a token the
 * URL pass would have removed.
 */
export function markPreviewDocumentLinks(doc: Document): void {
  for (const anchor of Array.from(doc.querySelectorAll("a, area"))) {
    anchor.removeAttribute(PREVIEW_LINK_REF_ATTRIBUTE);
    const href = anchor.getAttribute("href")?.trim() ?? "";
    const path = href.split(/[?#]/)[0] ?? "";
    if (path.length <= MAX_RELAYED_LINK_LENGTH && isProjectLinkReference(path)) {
      anchor.setAttribute(PREVIEW_LINK_REF_ATTRIBUTE, path);
    }
  }
}

/** The link a frame relayed, or `null` for any other or malformed message. */
export function parsePreviewLinkMessage(data: unknown): PreviewLinkMessage | null {
  if (!data || typeof data !== "object") return null;
  const { type, ref, url } = data as { type?: unknown; ref?: unknown; url?: unknown };
  if (type === PREVIEW_OPEN_LINK_MESSAGE_TYPE) {
    return typeof ref === "string" && ref.length > 0 && ref.length <= MAX_RELAYED_LINK_LENGTH
      ? { kind: "project", reference: ref }
      : null;
  }
  if (type === PREVIEW_OPEN_URL_MESSAGE_TYPE) {
    if (typeof url !== "string" || url.length > MAX_RELAYED_LINK_LENGTH) return null;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      return parsed.username || parsed.password ? null : { kind: "web", url: parsed.href };
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Inside the frame: a click on a link is reported to the app instead of
 * navigating the frame. The link is read when it is clicked, so one the page's
 * script created or changed after load counts too: a link the URL pass emptied
 * to `#` reports the path it was marked with, any other relative link reports
 * its own path (query and fragment dropped), and an http(s) link its address. A
 * same-page `#section` link moves the frame's own fragment (`location.hash`), so
 * it scrolls, fires `hashchange` for hash-routed pages and matches `:target` — a
 * srcdoc document takes the app's address as its base, so following any
 * relative `href` would navigate the frame to the app. A bare `#` with no mark,
 * and a root (`/…`) link, do nothing. Bubble phase, so a page's own click
 * handler that already handled the click wins. The app re-checks everything.
 */
export const PREVIEW_LINK_RELAY_SOURCE = `(function(){if(window.__somicPreviewLinks)return;window.__somicPreviewLinks=true;function relay(type,key,value){var message={type:type};message[key]=value;window.parent.postMessage(message,"*");}document.addEventListener("click",function(event){if(event.defaultPrevented||event.button!==0)return;var target=event.target;var anchor=target&&target.closest?target.closest("a[href],area[href]"):null;if(!anchor)return;var href=(anchor.getAttribute("href")||"").trim();var ref=anchor.getAttribute(${JSON.stringify(
  PREVIEW_LINK_REF_ATTRIBUTE,
)});if(href==="#"&&ref){event.preventDefault();relay(${JSON.stringify(PREVIEW_OPEN_LINK_MESSAGE_TYPE)},"ref",ref);return;}if(href.charAt(0)==="#"){event.preventDefault();var id=href.slice(1);if(id)location.hash=id;return;}if(/^https?:\\/\\//i.test(href)){event.preventDefault();relay(${JSON.stringify(PREVIEW_OPEN_URL_MESSAGE_TYPE)},"url",href);return;}if(/^[a-z][a-z0-9+.-]*:/i.test(href))return;event.preventDefault();if(href.charAt(0)==="/")return;var path=href.split(/[?#]/)[0];if(path)relay(${JSON.stringify(PREVIEW_OPEN_LINK_MESSAGE_TYPE)},"ref",path);});}());`;

export const PREVIEW_LINK_RELAY_SCRIPT = `<script>${PREVIEW_LINK_RELAY_SOURCE}</script>`;
