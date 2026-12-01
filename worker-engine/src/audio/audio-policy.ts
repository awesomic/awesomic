import { ValidationError, WorkerError } from "@/shared/index.ts";

export const AUDIO_TRANSCRIPTION_MAX_BYTES = 25 * 1024 * 1024;

interface AudioFormat {
  extension: string;
  mimeType: string;
  matches(bytes: Uint8Array): boolean;
}

const startsWith = (bytes: Uint8Array, signature: readonly number[], offset = 0): boolean =>
  signature.every((byte, index) => bytes[offset + index] === byte);

const AUDIO_FORMATS: Record<string, AudioFormat> = {
  "audio/flac": {
    extension: "flac",
    mimeType: "audio/flac",
    matches: (bytes) => startsWith(bytes, [0x66, 0x4c, 0x61, 0x43]),
  },
  "audio/mp4": {
    extension: "mp4",
    mimeType: "audio/mp4",
    matches: (bytes) => startsWith(bytes, [0x66, 0x74, 0x79, 0x70], 4),
  },
  "audio/m4a": {
    extension: "m4a",
    mimeType: "audio/m4a",
    matches: (bytes) => startsWith(bytes, [0x66, 0x74, 0x79, 0x70], 4),
  },
  "audio/mpeg": {
    extension: "mp3",
    mimeType: "audio/mpeg",
    matches: (bytes) =>
      startsWith(bytes, [0x49, 0x44, 0x33]) ||
      (bytes[0] === 0xff && bytes[1] !== undefined && (bytes[1] & 0xe0) === 0xe0),
  },
  "audio/ogg": {
    extension: "ogg",
    mimeType: "audio/ogg",
    matches: (bytes) => startsWith(bytes, [0x4f, 0x67, 0x67, 0x53]),
  },
  "audio/wav": {
    extension: "wav",
    mimeType: "audio/wav",
    matches: (bytes) => startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x41, 0x56, 0x45], 8),
  },
  "audio/x-wav": {
    extension: "wav",
    mimeType: "audio/wav",
    matches: (bytes) => startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x41, 0x56, 0x45], 8),
  },
  "audio/webm": {
    extension: "webm",
    mimeType: "audio/webm",
    matches: (bytes) => startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3]),
  },
};

export interface ValidatedAudioFormat {
  extension: string;
  mimeType: string;
}

export function normalizedAudioContentType(raw: string): string {
  return raw.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

export function validateAudioUpload(contentType: string, bytes: Uint8Array): ValidatedAudioFormat {
  if (bytes.byteLength === 0) throw new ValidationError("Audio body is empty");
  if (bytes.byteLength > AUDIO_TRANSCRIPTION_MAX_BYTES) {
    throw new WorkerError(
      `Audio exceeds the ${AUDIO_TRANSCRIPTION_MAX_BYTES}-byte limit`,
      "AUDIO_TRANSCRIPTION_TOO_LARGE",
      413,
    );
  }

  const normalized = normalizedAudioContentType(contentType);
  const format = AUDIO_FORMATS[normalized];
  if (!format) {
    throw new ValidationError("Unsupported audio content type", { content_type: "unsupported" });
  }
  if (!format.matches(bytes)) {
    throw new ValidationError("Audio content does not match its declared content type", {
      content_type: "signature mismatch",
    });
  }
  return { extension: format.extension, mimeType: format.mimeType };
}
