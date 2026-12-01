/**
 * The image types that may become a same-origin `blob:` URL. A raster image
 * cannot run script. SVG (and anything else a browser can render as a
 * document) can: a `blob:` URL drops the file route's sandbox CSP and
 * attachment headers and runs with Studio's origin, so it never qualifies.
 */
const RASTER_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]);

export function isRasterImageType(mimeType: string): boolean {
  return RASTER_IMAGE_TYPES.has(mimeType.split(";")[0]?.trim().toLowerCase() ?? "");
}

const references = new Map<string, number>();

function clearOnPageHide(event: PageTransitionEvent): void {
  // A page kept in the back/forward cache comes back with its images: revoking
  // now would leave them broken after Back. The listener stays for the real unload.
  if (event.persisted) return;
  window.removeEventListener("pagehide", clearOnPageHide);
  for (const url of references.keys()) URL.revokeObjectURL(url);
  references.clear();
}

export function retainPublicationObjectUrl(url: string): void {
  const count = references.get(url);
  if (count === undefined) return;
  references.set(url, count + 1);
}

export function registerPublicationObjectUrl(url: string): void {
  if (references.size === 0 && typeof window !== "undefined") {
    window.addEventListener("pagehide", clearOnPageHide);
  }
  references.set(url, 1);
}

export function releasePublicationObjectUrl(url: string): void {
  const count = references.get(url);
  if (count === undefined) return;
  if (count > 1) {
    references.set(url, count - 1);
    return;
  }
  references.delete(url);
  URL.revokeObjectURL(url);
  if (references.size === 0 && typeof window !== "undefined") {
    window.removeEventListener("pagehide", clearOnPageHide);
  }
}
