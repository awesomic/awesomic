import { describe, expect, test } from "bun:test";

import {
  sniffUploadMimeCandidates,
  UPLOADED_AUDIO_MAX_BYTES,
  UPLOADED_AUDIO_MIME_TYPES,
  UPLOADED_VIDEO_MAX_BYTES,
  UPLOADED_VIDEO_MIME_TYPES,
  uploadedAssetKindForMime,
  uploadMaxBytesForKind,
} from "../upload-media-types.ts";

describe("uploadedAssetKindForMime", () => {
  test("maps every allowed video MIME to uploaded_video", () => {
    expect(UPLOADED_VIDEO_MIME_TYPES).toEqual(["video/mp4", "video/webm", "video/quicktime"]);
    for (const mime of UPLOADED_VIDEO_MIME_TYPES) {
      expect(uploadedAssetKindForMime(mime)).toBe("uploaded_video");
    }
    expect(uploadedAssetKindForMime("VIDEO/MP4")).toBe("uploaded_video");
  });

  test("maps every allowed audio MIME to uploaded_audio", () => {
    expect(UPLOADED_AUDIO_MIME_TYPES).toEqual(["audio/mpeg", "audio/wav", "audio/mp4"]);
    for (const mime of UPLOADED_AUDIO_MIME_TYPES) {
      expect(uploadedAssetKindForMime(mime)).toBe("uploaded_audio");
    }
  });

  test("keeps the image rule: any image/* except SVG", () => {
    expect(uploadedAssetKindForMime("image/png")).toBe("uploaded_image");
    expect(uploadedAssetKindForMime("image/jpeg")).toBe("uploaded_image");
    expect(uploadedAssetKindForMime("image/svg+xml")).toBeNull();
  });

  test("rejects MIMEs outside the allowlists", () => {
    expect(uploadedAssetKindForMime("application/pdf")).toBeNull();
    expect(uploadedAssetKindForMime("video/x-msvideo")).toBeNull();
    expect(uploadedAssetKindForMime("audio/ogg")).toBeNull();
    expect(uploadedAssetKindForMime(null)).toBeNull();
    expect(uploadedAssetKindForMime(42)).toBeNull();
  });
});

describe("uploadMaxBytesForKind", () => {
  const GLOBAL_CAP = 2 * 1024 * 1024 * 1024;

  test("video caps at 512MB, audio at 64MB, image at the configured cap", () => {
    expect(UPLOADED_VIDEO_MAX_BYTES).toBe(512 * 1024 * 1024);
    expect(UPLOADED_AUDIO_MAX_BYTES).toBe(64 * 1024 * 1024);
    expect(uploadMaxBytesForKind("uploaded_video", GLOBAL_CAP)).toBe(UPLOADED_VIDEO_MAX_BYTES);
    expect(uploadMaxBytesForKind("uploaded_audio", GLOBAL_CAP)).toBe(UPLOADED_AUDIO_MAX_BYTES);
    expect(uploadMaxBytesForKind("uploaded_image", GLOBAL_CAP)).toBe(GLOBAL_CAP);
  });

  test("a tighter configured global cap wins over the per-kind cap", () => {
    expect(uploadMaxBytesForKind("uploaded_video", 1024)).toBe(1024);
    expect(uploadMaxBytesForKind("uploaded_audio", 1024)).toBe(1024);
  });
});

describe("sniffUploadMimeCandidates", () => {
  const ascii = (text: string) => Array.from(text, (c) => c.charCodeAt(0));
  const bytes = (...parts: (number | number[])[]) => new Uint8Array(parts.flat());

  test("identifies the image signatures unchanged", () => {
    expect(sniffUploadMimeCandidates(bytes(0x89, ascii("PNG"), 0x0d, 0x0a, 0x1a, 0x0a))).toEqual(["image/png"]);
    expect(sniffUploadMimeCandidates(bytes(0xff, 0xd8, 0xff, 0xe0))).toEqual(["image/jpeg"]);
    expect(sniffUploadMimeCandidates(bytes(ascii("RIFF"), [0, 0, 0, 0], ascii("WEBP")))).toEqual(["image/webp"]);
    expect(sniffUploadMimeCandidates(bytes(ascii("GIF89a")))).toEqual(["image/gif"]);
  });

  test("distinguishes WAVE from WEBP inside a RIFF container", () => {
    expect(sniffUploadMimeCandidates(bytes(ascii("RIFF"), [0, 0, 0, 0], ascii("WAVE")))).toEqual(["audio/wav"]);
  });

  test("an ISO BMFF ftyp box is ambiguous between video/mp4 and audio/mp4", () => {
    const isom = bytes([0, 0, 0, 0x18], ascii("ftyp"), ascii("isom"), [0, 0, 0, 0]);
    expect(sniffUploadMimeCandidates(isom)).toEqual(["video/mp4", "audio/mp4"]);
  });

  test("pins quicktime and M4A by their ftyp major brand", () => {
    expect(sniffUploadMimeCandidates(bytes([0, 0, 0, 0x14], ascii("ftyp"), ascii("qt  ")))).toEqual([
      "video/quicktime",
    ]);
    expect(sniffUploadMimeCandidates(bytes([0, 0, 0, 0x18], ascii("ftyp"), ascii("M4A "), [0, 0, 0, 0]))).toEqual([
      "audio/mp4",
    ]);
  });

  test("identifies webm by the EBML header", () => {
    expect(sniffUploadMimeCandidates(bytes(0x1a, 0x45, 0xdf, 0xa3))).toEqual(["video/webm"]);
  });

  test("identifies mp3 by ID3 tag or frame sync", () => {
    expect(sniffUploadMimeCandidates(bytes(ascii("ID3"), [4, 0, 0]))).toEqual(["audio/mpeg"]);
    expect(sniffUploadMimeCandidates(bytes(0xff, 0xfb, 0x90))).toEqual(["audio/mpeg"]);
  });

  test("returns no candidates for unrecognized bytes", () => {
    expect(sniffUploadMimeCandidates(bytes(ascii("%PDF-1.7")))).toEqual([]);
    expect(sniffUploadMimeCandidates(new Uint8Array(0))).toEqual([]);
  });
});
