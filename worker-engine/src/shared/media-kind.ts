import { extname } from "node:path";

/**
 * Bun's MIME type for a path, without parameters. Bun before 1.4 matches the
 * extension case-sensitively (`Duck.GLB` would be application/octet-stream),
 * so look it up by the lowercased extension; CI and an older worker image run
 * 1.3.x.
 */
export function mimeTypeForPath(path: string): string {
  const type = Bun.file(`file${extname(path).toLowerCase()}`).type;
  return type.split(";")[0]?.trim().toLowerCase() || "application/octet-stream";
}

/**
 * A file a web page loads as media — an image, a sound, a video, a font, a 3D
 * model — judged by kind (Bun's MIME table names it), not by a list of
 * extensions, so a format nobody listed (a .glb model, a .ktx2 texture) is
 * covered while data, source and notes (.json, .md, .ts, .env) are not.
 *
 * Only a hint for what a Trends copy looks for in a page's scripts: the copy
 * reads through the share link, whose closed extension list
 * (`shared/public-page-assets.ts`) decides what it may carry.
 */
const MEDIA_KINDS = new Set(["image", "audio", "video", "font", "model"]);

export function isMediaFilePath(path: string): boolean {
  return MEDIA_KINDS.has(mimeTypeForPath(path).split("/")[0] ?? "");
}
