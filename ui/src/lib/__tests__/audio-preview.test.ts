import { describe, expect, it } from "bun:test";
import { isAudioFileName, isAudioMimeType, isAudioProjectFile, streamedMediaKind } from "../audio-preview";

describe("audio-preview helpers", () => {
  it("detects audio MIME types with parameters", () => {
    expect(isAudioMimeType("audio/mpeg")).toBe(true);
    expect(isAudioMimeType("audio/mp4; codecs=mp4a.40.2")).toBe(true);
    expect(isAudioMimeType("video/mp4")).toBe(false);
    expect(isAudioMimeType(null)).toBe(false);
  });

  it("detects audio file extensions when MIME is generic", () => {
    expect(isAudioFileName("music/04-rising-forest.mp3")).toBe(true);
    expect(isAudioFileName("voice/take.M4A")).toBe(true);
    expect(isAudioFileName("voice/take.wav?download=1")).toBe(true);
    expect(isAudioFileName("notes/take.txt")).toBe(false);
  });

  it("detects project audio files by MIME or filename", () => {
    expect(isAudioProjectFile({ name: "music/04-rising-forest.mp3", mimeType: "audio/mpeg" })).toBe(true);
    expect(isAudioProjectFile({ name: "music/track.flac", mimeType: "application/octet-stream" })).toBe(true);
    expect(isAudioProjectFile({ name: "clips/render.mp4", mimeType: "video/mp4" })).toBe(false);
  });

  it("picks one player per file, video winning a tie", () => {
    expect(streamedMediaKind({ name: "uploads/voice-note.mp3", mimeType: "audio/mpeg" })).toBe("audio");
    expect(streamedMediaKind({ name: "clips/render.mp4", mimeType: "video/mp4" })).toBe("video");
    // Ogg is both: the <video> element plays audio-only Ogg too, as before.
    expect(streamedMediaKind({ name: "music/loop.ogg", mimeType: "audio/ogg" })).toBe("video");
    expect(streamedMediaKind({ name: "docs/brief.pdf", mimeType: "application/pdf" })).toBeNull();
  });
});
