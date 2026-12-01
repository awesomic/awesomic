import { describe, expect, it } from "bun:test";
import type { ProjectFile } from "../../api/files";
import { isVideoFileName, isVideoMimeType, isVideoProjectFile } from "../video-preview";

function file(overrides: Partial<ProjectFile> = {}): Pick<ProjectFile, "name" | "mimeType"> {
  return {
    name: "clip.mp4",
    mimeType: "video/mp4",
    ...overrides,
  };
}

describe("video-preview helpers", () => {
  it("detects video MIME types with parameters", () => {
    expect(isVideoMimeType("video/mp4; codecs=avc1")).toBe(true);
    expect(isVideoMimeType("image/png")).toBe(false);
    expect(isVideoMimeType(null)).toBe(false);
  });

  it("detects video file extensions when MIME is generic", () => {
    expect(isVideoFileName("videos/render.MP4")).toBe(true);
    expect(isVideoFileName("videos/render.mp4?download=1")).toBe(true);
    expect(isVideoFileName("notes/render.txt")).toBe(false);
  });

  it("detects project video files by MIME or filename", () => {
    expect(isVideoProjectFile(file())).toBe(true);
    expect(isVideoProjectFile(file({ name: "videos/render.mov", mimeType: "application/octet-stream" }))).toBe(true);
    expect(isVideoProjectFile(file({ name: "images/render.png", mimeType: "image/png" }))).toBe(false);
  });
});
