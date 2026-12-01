import { describe, expect, test } from "bun:test";
import { AUDIO_TRANSCRIPTION_MAX_BYTES, validateAudioUpload } from "./audio-policy.ts";

describe("validateAudioUpload", () => {
  test("accepts browser WebM audio when MIME and magic bytes agree", () => {
    const bytes = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x00]);
    expect(validateAudioUpload("audio/webm;codecs=opus", bytes)).toEqual({ extension: "webm", mimeType: "audio/webm" });
  });

  test("accepts Safari MP4 audio", () => {
    const bytes = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20]);
    expect(validateAudioUpload("audio/mp4", bytes)).toEqual({ extension: "mp4", mimeType: "audio/mp4" });
  });

  test("rejects unsupported MIME types", () => {
    expect(() => validateAudioUpload("application/octet-stream", new Uint8Array([1, 2, 3]))).toThrow(
      "Unsupported audio content type",
    );
  });

  test("rejects MIME spoofing", () => {
    expect(() => validateAudioUpload("audio/webm", new TextEncoder().encode("not webm"))).toThrow(
      "Audio content does not match",
    );
  });

  test("rejects empty and oversized uploads", () => {
    expect(() => validateAudioUpload("audio/webm", new Uint8Array())).toThrow("Audio body is empty");
    expect(() => validateAudioUpload("audio/webm", new Uint8Array(AUDIO_TRANSCRIPTION_MAX_BYTES + 1))).toThrow(
      "Audio exceeds",
    );
  });
});
