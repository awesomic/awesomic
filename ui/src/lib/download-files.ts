/**
 * The single blob-to-file save path for authenticated downloads.
 *
 * An anchor pointed at a bare API URL cannot carry the bearer header, so every
 * authenticated download fetches the bytes first and clicks an object URL
 * instead. That sequence — create, click, revoke — was written out by hand at
 * each call site; getting the revoke wrong there truncates the download in
 * Safari, so it lives in one place.
 */

/** Trigger a browser download of `blob` under `filename`. */
export function saveBlobAsFile(blob: Blob, filename: string): void {
  const blobUrl = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = blobUrl;
  anchor.download = filename;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    // `removeChild`, not `anchor.remove()`: this is the exact sequence both
    // deduped call sites ran, and keeping it identical means the extraction
    // cannot change behaviour for either of them.
    document.body.removeChild(anchor);
    // Revoke async: revoking in the same tick cancels the download in Safari.
    setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
  }
}

/**
 * Read the server's filename out of `Content-Disposition`.
 *
 * `filename*=UTF-8''…` (RFC 5987) is checked first because a header carrying
 * both means the plain `filename=` is the ASCII-only fallback.
 */
export function filenameFromContentDisposition(header: string | null): string | null {
  if (!header) return null;
  const extended = header.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
  if (extended?.[1]) {
    try {
      const decoded = decodeURIComponent(extended[1].trim());
      if (decoded) return decoded;
    } catch {
      // A malformed percent-escape is not worth failing the download over —
      // fall through to the plain parameter.
    }
  }
  const quoted = header.match(/filename="([^"]+)"/i);
  if (quoted?.[1]) return quoted[1].trim();
  const bare = header.match(/filename=([^;]+)/i);
  return bare?.[1]?.trim() ?? null;
}
