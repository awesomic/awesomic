// Team branding: a team's uploaded logo replaces the Awesomic mark and the
// favicon for its members. The logo URL travels on the auth user
// (`teamLogoUrl`); this module owns the favicon swap so it can always be undone.

import { containInSquare } from "@/utils/resize-image";

/** The Awesomic mark the shell shows when the team has no logo. */
export const DEFAULT_BRAND_LOGO_SRC = "/awesomic-logo.svg";

/** The favicon is always a square, whatever the logo's shape. */
const TEAM_FAVICON_SIZE = 64;
const TEAM_FAVICON_TYPE = "image/png";

const ORIGINAL_HREF_ATTR = "data-default-href";
const ORIGINAL_TYPE_ATTR = "data-default-type";

/**
 * Point every `<link rel="icon">` at `href`, or restore the defaults when it is
 * null. The original href/type are stashed on the element the first time it
 * is swapped, so a team switch or sign-out always returns to Awesomic's icon.
 */
export function applyTeamFavicon(doc: Document, href: string | null, type: string = TEAM_FAVICON_TYPE): void {
  for (const link of Array.from(doc.querySelectorAll<HTMLLinkElement>('link[rel~="icon"]'))) {
    if (!link.hasAttribute(ORIGINAL_HREF_ATTR)) {
      link.setAttribute(ORIGINAL_HREF_ATTR, link.getAttribute("href") ?? "");
      link.setAttribute(ORIGINAL_TYPE_ATTR, link.getAttribute("type") ?? "");
    }
    if (href) {
      link.setAttribute("href", href);
      link.setAttribute("type", type);
      continue;
    }
    link.setAttribute("href", link.getAttribute(ORIGINAL_HREF_ATTR) ?? "");
    const originalType = link.getAttribute(ORIGINAL_TYPE_ATTR);
    if (originalType) link.setAttribute("type", originalType);
    else link.removeAttribute("type");
    link.removeAttribute(ORIGINAL_HREF_ATTR);
    link.removeAttribute(ORIGINAL_TYPE_ATTR);
  }
}

export interface TeamFaviconDeps {
  /** A square PNG of the logo; rejects when the logo cannot be loaded or drawn. */
  render(logoUrl: string): Promise<Blob>;
  createObjectURL(blob: Blob): string;
  revokeObjectURL(url: string): void;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("team_logo_load_failed"));
    img.src = src;
  });
}

/** Draws the logo contained in a transparent `TEAM_FAVICON_SIZE` square, so a wide wordmark is never stretched. */
async function renderSquareFavicon(logoUrl: string): Promise<Blob> {
  const img = await loadImage(logoUrl);
  const canvas = document.createElement("canvas");
  canvas.width = TEAM_FAVICON_SIZE;
  canvas.height = TEAM_FAVICON_SIZE;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("canvas_2d_unavailable");
  const rect = containInSquare(img.naturalWidth, img.naturalHeight, TEAM_FAVICON_SIZE);
  ctx.drawImage(img, rect.x, rect.y, rect.width, rect.height);
  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("canvas_to_blob_failed"))), TEAM_FAVICON_TYPE);
  });
}

const browserFaviconDeps: TeamFaviconDeps = {
  render: renderSquareFavicon,
  createObjectURL: (blob) => URL.createObjectURL(blob),
  revokeObjectURL: (url) => URL.revokeObjectURL(url),
};

/**
 * Show the team logo as the favicon once it has loaded, or keep the Awesomic
 * icon when there is none or it fails to load (removed moments ago, offline).
 * Returns the cleanup: it restores the default, drops a result that arrives
 * after a newer URL took over, and revokes the object URL it created.
 */
export function syncTeamFavicon(
  doc: Document,
  logoUrl: string | null,
  deps: TeamFaviconDeps = browserFaviconDeps,
): () => void {
  applyTeamFavicon(doc, null);
  if (!logoUrl) return () => applyTeamFavicon(doc, null);

  let active = true;
  let objectUrl: string | null = null;
  deps.render(logoUrl).then(
    (blob) => {
      if (!active) return;
      objectUrl = deps.createObjectURL(blob);
      applyTeamFavicon(doc, objectUrl);
    },
    () => {
      if (active) applyTeamFavicon(doc, null);
    },
  );
  return () => {
    active = false;
    applyTeamFavicon(doc, null);
    if (objectUrl) deps.revokeObjectURL(objectUrl);
  };
}
