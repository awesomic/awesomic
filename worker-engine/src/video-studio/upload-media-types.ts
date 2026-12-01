/**
 * MIME/kind boundary for the video-studio two-phase upload.
 *
 * The upload routes accept images (any `image/*` except SVG), a closed list of
 * video containers, and a closed list of audio containers. The declared
 * `mime_type` decides the `video_assets.kind`; the streamed leading bytes are
 * sniffed at upload-complete and must be compatible with that declaration so
 * the server never serves a false `Content-Type`.
 */

export type UploadedAssetKind = "uploaded_image" | "uploaded_video" | "uploaded_audio";

const SVG_MIME = "image/svg+xml";

// Wire-visible allowlists: the editor upload adapter sends exactly these.
export const UPLOADED_VIDEO_MIME_TYPES = ["video/mp4", "video/webm", "video/quicktime"] as const;
export const UPLOADED_AUDIO_MIME_TYPES = ["audio/mpeg", "audio/wav", "audio/mp4"] as const;

// Per-kind size caps. Images keep the configured `maxUploadBytes`; video and
// audio are additionally capped here (the tighter of the two wins, since the
// server's request-body limit is `maxUploadBytes`).
export const UPLOADED_VIDEO_MAX_BYTES = 512 * 1024 * 1024;
export const UPLOADED_AUDIO_MAX_BYTES = 64 * 1024 * 1024;

const VIDEO_MIMES: ReadonlySet<string> = new Set(UPLOADED_VIDEO_MIME_TYPES);
const AUDIO_MIMES: ReadonlySet<string> = new Set(UPLOADED_AUDIO_MIME_TYPES);

/** Map a declared MIME to the `video_assets.kind` it creates, or null if unsupported. */
export function uploadedAssetKindForMime(raw: unknown): UploadedAssetKind | null {
  if (typeof raw !== "string") return null;
  const m = raw.toLowerCase();
  if (m.startsWith("image/") && m !== SVG_MIME) return "uploaded_image";
  if (VIDEO_MIMES.has(m)) return "uploaded_video";
  if (AUDIO_MIMES.has(m)) return "uploaded_audio";
  return null;
}

/** Effective per-file byte cap for an upload of `kind` under the configured global cap. */
export function uploadMaxBytesForKind(kind: UploadedAssetKind, maxUploadBytes: number): number {
  if (kind === "uploaded_video") return Math.min(UPLOADED_VIDEO_MAX_BYTES, maxUploadBytes);
  if (kind === "uploaded_audio") return Math.min(UPLOADED_AUDIO_MAX_BYTES, maxUploadBytes);
  return maxUploadBytes;
}

function asciiAt(head: Uint8Array, offset: number, text: string): boolean {
  if (head.length < offset + text.length) return false;
  for (let i = 0; i < text.length; i++) {
    if (head[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

/**
 * Sniff the MIME candidates from leading bytes (16 are enough for every
 * supported container). Returns every declared MIME the signature is
 * compatible with: an ISO BMFF `ftyp` box is ambiguous between `video/mp4`
 * and `audio/mp4` unless the major brand pins it, so the caller checks that
 * the declared MIME is *a member* rather than an exact match.
 */
export function sniffUploadMimeCandidates(head: Uint8Array): string[] {
  if (head.length >= 8 && head[0] === 0x89 && asciiAt(head, 1, "PNG")) return ["image/png"];
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return ["image/jpeg"];
  if (asciiAt(head, 0, "RIFF")) {
    if (asciiAt(head, 8, "WEBP")) return ["image/webp"];
    if (asciiAt(head, 8, "WAVE")) return ["audio/wav"];
    return [];
  }
  if (asciiAt(head, 0, "GIF8")) return ["image/gif"];
  // Matroska/WebM EBML header.
  if (head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) {
    return ["video/webm"];
  }
  if (asciiAt(head, 4, "ftyp")) {
    if (asciiAt(head, 8, "qt")) return ["video/quicktime"];
    if (asciiAt(head, 8, "M4A") || asciiAt(head, 8, "M4B")) return ["audio/mp4"];
    return ["video/mp4", "audio/mp4"];
  }
  // MP3: ID3 tag or a bare MPEG audio frame sync (0xFF followed by 111xxxxx).
  if (asciiAt(head, 0, "ID3")) return ["audio/mpeg"];
  if (head.length >= 2 && head[0] === 0xff && ((head[1] as number) & 0xe0) === 0xe0) return ["audio/mpeg"];
  return [];
}
