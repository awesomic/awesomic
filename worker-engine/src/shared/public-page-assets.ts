import { extname } from "node:path";

/**
 * What a shared page makes public beside it: the stylesheets, media and web
 * app manifest it loads, by a closed list of extensions, so anything else (data, source,
 * notes, a .psd or .tif nobody meant to publish) stays private. A list, not a
 * MIME kind: Bun's table classes far more as media and changes with the Bun
 * version. The Trends copy reads through this same share link, and the migration of
 * an older run-based showcase reads its run folder under this same list, so
 * a Trends copy can never carry more than this.
 */
const PUBLIC_PAGE_ASSET_EXTENSIONS = new Set([
  ".avif",
  ".bmp",
  ".css",
  ".eot",
  ".gif",
  ".glb",
  ".gltf",
  ".ico",
  ".jpeg",
  ".jpg",
  ".ktx2",
  ".m4a",
  ".m4v",
  ".mov",
  ".mp3",
  ".mp4",
  ".ogg",
  ".ogv",
  ".otf",
  ".png",
  ".svg",
  ".ttf",
  ".wav",
  ".webm",
  // A web app manifest is public by design: a browser fetches it without credentials.
  ".webmanifest",
  ".webp",
  ".woff",
  ".woff2",
]);
/** Scripts a browser runs; a shared index page may load them, a slide deck shares none. */
const PUBLIC_SCRIPT_EXTENSIONS = new Set([".js", ".mjs", ".wasm"]);

/** A file a shared slide deck makes public beside it. */
export function isPublicPresentationDeckAssetPath(path: string): boolean {
  return PUBLIC_PAGE_ASSET_EXTENSIONS.has(extname(path).toLowerCase());
}

/**
 * A file a shared page may make public beside it: its stylesheets, media, web
 * app manifest and scripts — everything under an `index.html`'s folder, or exactly what any
 * other page loads (`agent-cwd-page-shares.ts`).
 */
export function isPublicIndexAssetPath(path: string): boolean {
  return isPublicPresentationDeckAssetPath(path) || PUBLIC_SCRIPT_EXTENSIONS.has(extname(path).toLowerCase());
}
