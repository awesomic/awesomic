import { type RefObject, useEffect, useRef } from "react";
import { toast } from "sonner";
import { openExternalUrl, resolveExternalHttpUrl } from "@/lib/desktop-external-links";
import { parsePreviewLinkMessage } from "@/lib/preview-link-relay";
import { type ProjectLinkRef, resolveProjectLinkRefPath } from "@/lib/project-html-asset-ref";

/** One relayed open per gesture: a page script cannot turn one click into a stream of opens. */
export const PREVIEW_LINK_RELAY_COOLDOWN_MS = 1000;

const PREVIEW_EXTERNAL_URL_OFFER_ID = "preview-external-url-offer";
/** How much of a long address the offer shows; the host in its title is always whole. */
const MAX_OFFER_URL_LENGTH = 120;

/** Whether an offer is on screen; while it is, a newer one is dropped so the address cannot change under the cursor. */
let offerShowing = false;

/**
 * A web address a page asks to open is offered, not opened: the tab opens from the
 * person's own click on Open, a gesture no page script can make. Focus and activation
 * alone cannot prove the click was on the link — WebKit lets a page script move focus
 * into its frame while the person clicks elsewhere in the app. One offer at a time,
 * and the first one stays until it goes away, so the address the person read is the
 * one Open opens.
 */
export function offerExternalUrl(url: string, notify: typeof toast = toast): void {
  if (offerShowing) return;
  offerShowing = true;
  const settle = () => {
    offerShowing = false;
  };
  notify(`This preview wants to open ${new URL(url).host}`, {
    id: PREVIEW_EXTERNAL_URL_OFFER_ID,
    description: url.length > MAX_OFFER_URL_LENGTH ? `${url.slice(0, MAX_OFFER_URL_LENGTH)}…` : url,
    action: {
      label: "Open",
      onClick: () => {
        settle();
        openExternalUrl(url);
      },
    },
    onDismiss: settle,
    onAutoClose: settle,
  });
}

/** True during a person's gesture; a browser that cannot say is treated as having none. */
function hasUserActivation(): boolean {
  const activation = (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation;
  return activation?.isActive ?? false;
}

/**
 * Follows the links a sandboxed HTML preview relays (see `preview-link-relay`). The
 * frame runs agent-authored scripts, so a message counts only when it comes from
 * `iframeRef`'s own frame, while that frame holds focus (the person's click or key
 * went into it, not into the chat) during a gesture, and at most once per
 * `PREVIEW_LINK_RELAY_COOLDOWN_MS`. A project link, re-resolved against `pagePath`,
 * goes to `onOpenLink` — the worst a page that steals focus can do is show another of
 * the project's own files, once a second; a web address outside the app goes to
 * `openWebUrl`, by default offered for the person to open. Without `onOpenLink` (a
 * thumbnail, a card) nothing is followed.
 */
export function usePreviewLinkRelay(
  iframeRef: RefObject<HTMLIFrameElement | null>,
  pagePath: string | null,
  onOpenLink: ((target: ProjectLinkRef) => void) | undefined,
  openWebUrl: (url: string) => void = offerExternalUrl,
): void {
  const latest = useRef({ onOpenLink, openWebUrl });
  latest.current = { onOpenLink, openWebUrl };
  const lastOpenAtRef = useRef(Number.NEGATIVE_INFINITY);
  const enabled = onOpenLink !== undefined;
  useEffect(() => {
    if (!enabled) return;
    const onMessage = (event: MessageEvent) => {
      const frame = iframeRef.current;
      if (!frame || event.source !== frame.contentWindow) return;
      const message = parsePreviewLinkMessage(event.data);
      if (!message || !hasUserActivation() || document.activeElement !== frame) return;
      const now = Date.now();
      if (now - lastOpenAtRef.current < PREVIEW_LINK_RELAY_COOLDOWN_MS) return;
      if (message.kind === "web") {
        const external = resolveExternalHttpUrl(message.url, window.location.href);
        if (!external) return;
        lastOpenAtRef.current = now;
        latest.current.openWebUrl(external);
        return;
      }
      const target = pagePath ? resolveProjectLinkRefPath(message.reference, pagePath) : null;
      if (!target) return;
      lastOpenAtRef.current = now;
      latest.current.onOpenLink?.(target);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [enabled, iframeRef, pagePath]);
}
