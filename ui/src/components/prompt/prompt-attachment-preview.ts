export type PromptAttachmentPreviewKind = "image" | "pdf" | "text-source" | "audio" | "video" | "unsupported";

export interface PromptAttachmentPreviewClassifierInput {
  name: string;
  mimeType: string | null | undefined;
}

export const PROMPT_ATTACHMENT_TEXT_PREVIEW_MAX_BYTES = 1_048_576;

const ACTIVE_SOURCE_EXTENSIONS = new Set(["html", "htm", "svg"]);
const ACTIVE_SOURCE_MIME_TYPES = new Set(["text/html", "application/xhtml+xml", "image/svg+xml"]);

const RASTER_IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif"]);

const AUDIO_MIME_TYPES = new Set(["audio/mpeg", "audio/mp4", "audio/wav", "audio/ogg", "audio/webm"]);
const VIDEO_MIME_TYPES = new Set(["video/mp4", "video/webm"]);

const TEXT_SOURCE_MIME_TYPES = new Set([
  "text/plain",
  "text/markdown",
  "text/css",
  "text/csv",
  "text/javascript",
  "text/typescript",
  "text/jsx",
  "text/xml",
  "text/yaml",
  "text/x-yaml",
  "text/rtf",
  "application/json",
  "application/ld+json",
  "application/jsonl",
  "application/javascript",
  "application/x-javascript",
  "application/typescript",
  "application/x-typescript",
  "application/xml",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
]);

const TEXT_SOURCE_EXTENSIONS = new Set([
  "txt",
  "md",
  "markdown",
  "mdx",
  "rtf",
  "csv",
  "css",
  "scss",
  "sass",
  "less",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "ts",
  "tsx",
  "json",
  "jsonl",
  "yaml",
  "yml",
  "toml",
  "xml",
  "vue",
  "svelte",
  "astro",
  "tex",
  ...ACTIVE_SOURCE_EXTENSIONS,
]);

function normalizedMimeType(mimeType: string | null | undefined): string {
  return mimeType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

function extensionOf(name: string): string {
  const basename = name.split(/[\\/]/).pop() ?? name;
  const dot = basename.lastIndexOf(".");
  return dot >= 0 ? basename.slice(dot + 1).toLowerCase() : "";
}

/**
 * Decode a byte prefix without synthesizing U+FFFD when the byte cap splits
 * the final UTF-8 code point. Invalid complete sequences still use the
 * platform decoder's normal replacement behavior.
 */
export function decodeCompleteUtf8(bytes: Uint8Array): string {
  let completeLength = bytes.byteLength;
  if (completeLength > 0) {
    let leadIndex = completeLength - 1;
    while (leadIndex >= 0 && completeLength - leadIndex <= 4) {
      const byte = bytes[leadIndex];
      if (byte === undefined || (byte & 0xc0) !== 0x80) break;
      leadIndex -= 1;
    }

    const lead = bytes[leadIndex];
    if (leadIndex >= 0 && lead !== undefined) {
      const expectedLength =
        (lead & 0x80) === 0
          ? 1
          : (lead & 0xe0) === 0xc0
            ? 2
            : (lead & 0xf0) === 0xe0
              ? 3
              : (lead & 0xf8) === 0xf0
                ? 4
                : 1;
      const availableLength = completeLength - leadIndex;
      if (expectedLength > availableLength) completeLength = leadIndex;
    }
  }
  return new TextDecoder("utf-8").decode(bytes.subarray(0, completeLength));
}

/**
 * Fail-closed preview classifier. Active document formats take precedence
 * across both filename and MIME signals so they can only render as escaped
 * source, never through an executable image/document surface.
 */
export function classifyPromptAttachmentPreview(
  input: PromptAttachmentPreviewClassifierInput,
): PromptAttachmentPreviewKind {
  const mimeType = normalizedMimeType(input.mimeType);
  const extension = extensionOf(input.name);

  if (ACTIVE_SOURCE_EXTENSIONS.has(extension) || ACTIVE_SOURCE_MIME_TYPES.has(mimeType)) return "text-source";
  if (RASTER_IMAGE_MIME_TYPES.has(mimeType)) return "image";
  if (mimeType === "application/pdf" || extension === "pdf") return "pdf";
  if (AUDIO_MIME_TYPES.has(mimeType)) return "audio";
  if (VIDEO_MIME_TYPES.has(mimeType)) return "video";
  if (TEXT_SOURCE_MIME_TYPES.has(mimeType) || TEXT_SOURCE_EXTENSIONS.has(extension)) return "text-source";
  return "unsupported";
}
