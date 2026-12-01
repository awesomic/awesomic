import { PREVIEW_EDIT_DESKTOP_MIN_WIDTH, type PreviewEditViewport } from "./preview-edit-protocol";
import { PREVIEW_RENDER_WIDTHS } from "./preview-viewport";

type PreviewViewport = "desktop" | "tablet" | "mobile";

/**
 * The saved-CSS scope an edit should land in. The page reports the scope it
 * actually renders at (`edit-ready`), and that report always wins: it is the
 * same media query the saved CSS uses, so an edit can never land in a scope the
 * page isn't showing. Until the first report arrives (the moment after load),
 * the scope follows the frame's render width: Tablet (768px) and Mobile (375px)
 * render below the desktop breakpoint, Desktop renders at 1280px or wider.
 */
export function resolveEditScope(reported: PreviewEditViewport | null, viewport: PreviewViewport): PreviewEditViewport {
  if (reported) return reported;
  if (viewport === "desktop") return "desktop";
  return PREVIEW_RENDER_WIDTHS[viewport] >= PREVIEW_EDIT_DESKTOP_MIN_WIDTH ? "desktop" : "mobile";
}

/** Which screens an edit in each scope reaches, in the user's words. */
export const EDIT_SCOPE_LABEL: Record<PreviewEditViewport, string> = {
  desktop: "Computers & large tablets (769px+)",
  mobile: "Phones & small tablets (up to 768px)",
};

/** What an edit in each scope leaves untouched. */
export const EDIT_SCOPE_HINT: Record<PreviewEditViewport, string> = {
  desktop: "Changes here don't affect phones. Switch the preview to Tablet or Mobile to edit them separately.",
  mobile: "Changes here don't affect computers. Switch the preview to Desktop to edit them separately.",
};
