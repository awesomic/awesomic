/**
 * The single `Range` header parser for every route that streams stored bytes.
 *
 * The stored-media routes (Video Studio assets, project file content,
 * published sites, gallery covers) each carried their own copy of
 * `/bytes=(\d+)-(\d*)/`, which
 * requires a digit immediately after `bytes=` and therefore cannot express a
 * SUFFIX range — `bytes=-N`, "the last N bytes" (RFC 7233 §2.1). Every such
 * request was answered 416.
 *
 * That is the exact request a media element makes to locate the `moov` atom of
 * an MP4 that is not faststart-encoded. Only the ffmpeg export path writes
 * `+faststart` (queue/video-ffmpeg.ts); clips downloaded straight from a video
 * provider keep their trailing `moov`, so the player fetched byte 0 onward,
 * asked for the tail, was refused, and rendered a 0:00 black frame with no
 * error on any surface — a 416 is a normal response, so nothing logged it.
 *
 * Returns the resolved absolute byte offsets, or `null` when the request is
 * unsatisfiable and the caller must answer `416` carrying the unsatisfied
 * `Content-Range` form for the entity length. Pure, so it is tested apart from
 * any route.
 */

export interface ByteRange {
  /** First byte offset, inclusive. */
  start: number;
  /** Last byte offset, inclusive. */
  end: number;
}

/**
 * Leading spec of a `bytes=` range set. Both positions are optional
 * individually (`bytes=0-`, `bytes=-500`) but never together; that pair is
 * rejected below rather than in the pattern, so `bytes=-` fails as malformed
 * instead of silently matching. A multi-range set (`bytes=0-1,5-6`) matches its
 * first spec: these routes answer with a single `206`, never
 * `multipart/byteranges`, which is what they already did. The first spec must
 * end at the header end or a comma, so `bytes=0-9garbage` is malformed rather
 * than read as `0-9`.
 */
const BYTE_RANGE_SPEC = /^\s*bytes\s*=\s*(\d*)-(\d*)\s*(?:,|$)/i;

export function parseByteRange(rangeHeader: string, size: number): ByteRange | null {
  if (!Number.isSafeInteger(size) || size <= 0) return null;

  // No whitespace inside the spec (RFC 9110 allows none): `\s*` on both sides
  // of an optional digit group overlaps on a long run of spaces and backtracks
  // quadratically, and some of these routes serve anonymous visitors.
  const spec = BYTE_RANGE_SPEC.exec(rangeHeader);
  if (!spec) return null;
  const firstPos = spec[1] ?? "";
  const lastPos = spec[2] ?? "";
  if (firstPos === "" && lastPos === "") return null;

  // Suffix form: `bytes=-N` is the last N bytes, not a range starting at N.
  if (firstPos === "") {
    const suffixLength = Number(lastPos);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return null;
    // A suffix at least as long as the entity means the whole entity, not an
    // out-of-bounds read.
    return { start: suffixLength >= size ? 0 : size - suffixLength, end: size - 1 };
  }

  const start = Number(firstPos);
  if (!Number.isSafeInteger(start) || start < 0 || start >= size) return null;
  if (lastPos === "") return { start, end: size - 1 };

  const last = Number(lastPos);
  if (!Number.isSafeInteger(last) || last < start) return null;
  // A last position past the end is "the remainder", not an error.
  return { start, end: Math.min(last, size - 1) };
}
