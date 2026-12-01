export const PUBLISH_BUNDLE_MANIFEST_VERSION = 1 as const;

export const PUBLISH_BUNDLE_MAX_FILES = 512;
// Materialization and validation currently buffer individual files, so keep the
// per-file ceiling well below the aggregate bundle allowance.
export const PUBLISH_BUNDLE_MAX_FILE_BYTES = 40 * 1024 * 1024;
export const PUBLISH_BUNDLE_MAX_TOTAL_BYTES = 200 * 1024 * 1024;
export const PUBLISH_BUNDLE_MAX_PATH_BYTES = 200;

export const PUBLISH_BUNDLE_DIGEST_ALGORITHM = "sha256" as const;

export const PUBLISH_BUNDLE_ALLOWED_MIME_BY_EXTENSION = {
  ".css": "text/css",
  ".html": "text/html",
  ".js": "text/javascript",
  ".json": "application/json",
  ".markdown": "text/markdown",
  ".md": "text/markdown",
  ".mjs": "text/javascript",
  ".txt": "text/plain",
  // Static-asset extensions added for Gallery frozen-copy bundles (hero
  // images, video, fonts) — the earlier text-only set matched Sites/docs-site,
  // its only callers before Gallery. Additive: no existing caller emits these.
  ".avif": "image/avif",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".mp4": "video/mp4",
  ".otf": "font/otf",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".webm": "video/webm",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
} as const;

export type PublishBundleContentType =
  (typeof PUBLISH_BUNDLE_ALLOWED_MIME_BY_EXTENSION)[keyof typeof PUBLISH_BUNDLE_ALLOWED_MIME_BY_EXTENSION];

// The original text-only extensions must decode as valid UTF-8 (the manifest
// promises text content). The Gallery static-asset extensions are binary —
// requiring UTF-8 validity on real image/video/font bytes would reject every
// one of them, which is exactly the failure this reuse exists to fix.
const PUBLISH_BUNDLE_TEXT_CONTENT_TYPES: ReadonlySet<PublishBundleContentType> = new Set([
  "text/css",
  "text/html",
  "text/javascript",
  "application/json",
  "text/markdown",
  "text/plain",
]);

export function isPublishBundleTextContentType(contentType: string): boolean {
  return PUBLISH_BUNDLE_TEXT_CONTENT_TYPES.has(contentType as PublishBundleContentType);
}

export const PUBLISH_BUNDLE_ERROR_CODES = [
  "MANIFEST_NOT_OBJECT",
  "MANIFEST_UNKNOWN_FIELD",
  "MANIFEST_VERSION_UNSUPPORTED",
  "MANIFEST_FILES_INVALID",
  "MANIFEST_FILES_EMPTY",
  "MANIFEST_FILE_COUNT_EXCEEDED",
  "MANIFEST_FILE_NOT_OBJECT",
  "MANIFEST_FILE_UNKNOWN_FIELD",
  "MANIFEST_FILE_PATH_INVALID",
  "MANIFEST_FILE_PATH_EMPTY",
  "MANIFEST_FILE_PATH_ABSOLUTE",
  "MANIFEST_FILE_PATH_TRAVERSAL",
  "MANIFEST_FILE_PATH_DOT_SEGMENT",
  "MANIFEST_FILE_PATH_EMPTY_SEGMENT",
  "MANIFEST_FILE_PATH_BACKSLASH",
  "MANIFEST_FILE_PATH_TOO_LONG",
  "MANIFEST_FILE_PATH_NON_CANONICAL",
  "MANIFEST_FILE_PATH_COLLISION",
  "MANIFEST_FILE_EXTENSION_UNSUPPORTED",
  "MANIFEST_FILE_MIME_UNSUPPORTED",
  "MANIFEST_FILE_MIME_MISMATCH",
  "MANIFEST_FILE_SIZE_INVALID",
  "MANIFEST_FILE_SIZE_EXCEEDED",
  "MANIFEST_FILE_HASH_INVALID",
  "MANIFEST_TOTAL_SIZE_EXCEEDED",
  "BUNDLE_ROOT_INVALID",
  "BUNDLE_ROOT_UNREADABLE",
  "BUNDLE_PATH_SYMLINK",
  "BUNDLE_PATH_NOT_REGULAR",
  "BUNDLE_FILE_COUNT_EXCEEDED",
  "BUNDLE_TOTAL_SIZE_EXCEEDED",
  "BUNDLE_FILE_MISSING",
  "BUNDLE_EXTRA_FILE",
  "BUNDLE_FILE_SIZE_MISMATCH",
  "BUNDLE_FILE_HASH_MISMATCH",
  "BUNDLE_FILE_INVALID_UTF8",
  "BUNDLE_FILE_READ_FAILED",
] as const;

export type PublishBundleErrorCode = (typeof PUBLISH_BUNDLE_ERROR_CODES)[number];
