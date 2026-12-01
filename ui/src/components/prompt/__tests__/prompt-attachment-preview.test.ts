import { describe, expect, it } from "bun:test";
import {
  classifyPromptAttachmentPreview,
  decodeCompleteUtf8,
  type PromptAttachmentPreviewKind,
} from "../prompt-attachment-preview";

function classify(name: string, mimeType: string | null): PromptAttachmentPreviewKind {
  return classifyPromptAttachmentPreview({ name, mimeType });
}

describe("classifyPromptAttachmentPreview", () => {
  it.each([
    ["page.html", "image/png"],
    ["page.HTM", "video/mp4"],
    ["icon.svg", "image/png"],
    ["photo.png", "text/html; charset=utf-8"],
    ["photo.png", "application/xhtml+xml"],
    ["photo.png", "image/svg+xml; charset=utf-8"],
  ])("routes active content %s / %s to escaped text source before other allowlists", (name, mimeType) => {
    expect(classify(name, mimeType)).toBe("text-source");
  });

  it.each([
    ["photo.png", "image/png"],
    ["photo.jpg", "image/jpeg"],
    ["photo.webp", "image/webp"],
    ["photo.gif", "image/gif"],
    ["photo.avif", "image/avif"],
  ])("allows raster image MIME %s / %s", (name, mimeType) => {
    expect(classify(name, mimeType)).toBe("image");
  });

  it.each([
    ["brief.pdf", "application/pdf"],
    ["BRIEF.PDF", "application/octet-stream"],
  ])("recognizes explicit PDF input %s / %s", (name, mimeType) => {
    expect(classify(name, mimeType)).toBe("pdf");
  });

  it.each([
    ["voice.bin", "audio/mpeg"],
    ["voice.bin", "audio/mp4"],
    ["voice.bin", "audio/wav"],
    ["voice.bin", "audio/ogg"],
    ["voice.bin", "audio/webm"],
  ])("allows audio MIME %s / %s", (name, mimeType) => {
    expect(classify(name, mimeType)).toBe("audio");
  });

  it.each([
    ["clip.bin", "video/mp4"],
    ["clip.bin", "video/webm"],
  ])("allows video MIME %s / %s", (name, mimeType) => {
    expect(classify(name, mimeType)).toBe("video");
  });

  it.each([
    ["notes.txt", "application/octet-stream"],
    ["README.md", null],
    ["component.tsx", ""],
    ["data.bin", "application/json; charset=utf-8"],
    ["styles.bin", "text/css"],
  ])("recognizes known text MIME or extension %s / %s", (name, mimeType) => {
    expect(classify(name, mimeType)).toBe("text-source");
  });

  it.each([
    ["archive.zip", "application/zip"],
    ["legacy.doc", "application/msword"],
    ["bitmap.bmp", "image/bmp"],
    ["unknown.bin", null],
  ])("fails closed for unsupported input %s / %s", (name, mimeType) => {
    expect(classify(name, mimeType)).toBe("unsupported");
  });
});

describe("decodeCompleteUtf8", () => {
  it("preserves complete multibyte terminal characters", () => {
    expect(decodeCompleteUtf8(new TextEncoder().encode("hello 👋"))).toBe("hello 👋");
  });

  it.each([
    [new Uint8Array([0x61, 0xc2]), "a"],
    [new Uint8Array([0x61, 0xe2, 0x82]), "a"],
    [new Uint8Array([0x61, 0xf0, 0x9f, 0x91]), "a"],
  ])("removes an incomplete terminal sequence", (bytes, expected) => {
    expect(decodeCompleteUtf8(bytes)).toBe(expected);
  });
});
