/**
 * What a frozen Trends file is, for the public file list: a closed set of
 * kinds the page shows an icon for. The stored mime type decides first; the
 * extension decides when the mime is generic or missing. Anything else is
 * `other`, so a new type never breaks the list.
 */
import { extname } from "node:path";

export const GALLERY_FILE_KINDS = [
  "html",
  "style",
  "script",
  "image",
  "font",
  "video",
  "audio",
  "data",
  "other",
] as const;
type GalleryFileKind = (typeof GALLERY_FILE_KINDS)[number];

const MIME_KINDS: Readonly<Record<string, GalleryFileKind>> = {
  "text/html": "html",
  "application/xhtml+xml": "html",
  "text/css": "style",
  "text/javascript": "script",
  "application/javascript": "script",
  "application/x-javascript": "script",
  "application/wasm": "script",
  "application/json": "data",
  "application/ld+json": "data",
  "application/xml": "data",
  "text/xml": "data",
  "text/csv": "data",
  "model/gltf+json": "data",
  "model/gltf-binary": "data",
};

const MIME_PREFIX_KINDS: ReadonlyArray<readonly [string, GalleryFileKind]> = [
  ["image/", "image"],
  ["font/", "font"],
  ["video/", "video"],
  ["audio/", "audio"],
];

const EXTENSION_KINDS: Readonly<Record<string, GalleryFileKind>> = {
  ".html": "html",
  ".htm": "html",
  ".css": "style",
  ".js": "script",
  ".mjs": "script",
  ".cjs": "script",
  ".wasm": "script",
  ".avif": "image",
  ".gif": "image",
  ".ico": "image",
  ".jpeg": "image",
  ".jpg": "image",
  ".png": "image",
  ".svg": "image",
  ".webp": "image",
  ".ktx2": "image",
  ".eot": "font",
  ".otf": "font",
  ".ttf": "font",
  ".woff": "font",
  ".woff2": "font",
  ".mov": "video",
  ".mp4": "video",
  ".webm": "video",
  ".m4a": "audio",
  ".mp3": "audio",
  ".ogg": "audio",
  ".wav": "audio",
  ".json": "data",
  ".csv": "data",
  ".xml": "data",
  ".glb": "data",
  ".gltf": "data",
};

/** The kind of one listed file, from its stored mime type first and its extension second. */
export function galleryFileKind(path: string, mime: string | null | undefined): GalleryFileKind {
  const essence = (mime ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const exact = MIME_KINDS[essence];
  if (exact) return exact;
  for (const [prefix, kind] of MIME_PREFIX_KINDS) {
    if (essence.startsWith(prefix)) return kind;
  }
  return EXTENSION_KINDS[extname(path).toLowerCase()] ?? "other";
}
