import { describe, expect, it } from "bun:test";
import { playCompletionChime } from "../completion-sound";

describe("playCompletionChime", () => {
  it("no-ops without throwing when the Web Audio API is unavailable", () => {
    // bun test has no `AudioContext`, so the synth path is unreachable. The
    // chime must degrade silently rather than crash the caller.
    expect(typeof AudioContext).toBe("undefined");
    expect(() => playCompletionChime()).not.toThrow();
  });
});
