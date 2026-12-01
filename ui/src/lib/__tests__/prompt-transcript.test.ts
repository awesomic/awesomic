import { describe, expect, it } from "bun:test";
import { insertPromptTranscript } from "../prompt-transcript";

describe("insertPromptTranscript", () => {
  it("inserts a trimmed transcript at the current caret", () => {
    expect(insertPromptTranscript("Build today", " a landing page ", 5, 5)).toEqual({
      value: "Build a landing page today",
      cursor: 20,
    });
  });

  it("replaces the selected text and preserves natural spacing", () => {
    expect(insertPromptTranscript("Build a dashboard today", "mobile app", 8, 17)).toEqual({
      value: "Build a mobile app today",
      cursor: 18,
    });
  });

  it("appends to an existing prompt with one separating space", () => {
    expect(insertPromptTranscript("Build a dashboard", "with live metrics", 17, 17)).toEqual({
      value: "Build a dashboard with live metrics",
      cursor: 35,
    });
  });

  it("does not change the prompt for an empty transcript", () => {
    expect(insertPromptTranscript("Keep this", "   ", 4, 8)).toEqual({ value: "Keep this", cursor: 4 });
  });

  it("clamps stale selection positions", () => {
    expect(insertPromptTranscript("Hello", "world", 99, 120)).toEqual({
      value: "Hello world",
      cursor: 11,
    });
  });
});
