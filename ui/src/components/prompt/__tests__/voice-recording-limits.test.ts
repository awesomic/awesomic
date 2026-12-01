import { describe, expect, it } from "bun:test";
import {
  formatRecordingElapsed,
  isRecordingNearLimit,
  MAX_PROMPT_RECORDING_SECONDS,
  PROMPT_RECORDING_AUDIO_BITS_PER_SECOND,
  recordingSecondsLeft,
} from "../voice-recording-limits";

describe("voice recording limits", () => {
  it("lets one voice message run ten minutes", () => {
    expect(MAX_PROMPT_RECORDING_SECONDS).toBe(600);
  });

  it("keeps the longest take far under the server's 25 MB upload cap", () => {
    const longestTakeBytes = (MAX_PROMPT_RECORDING_SECONDS * PROMPT_RECORDING_AUDIO_BITS_PER_SECOND) / 8;
    expect(longestTakeBytes).toBe(2_400_000);
    expect(longestTakeBytes).toBeLessThan(25 * 1024 * 1024);
  });

  it("formats the timer as m:ss past two minutes and at the cap", () => {
    expect(formatRecordingElapsed(7)).toBe("0:07");
    expect(formatRecordingElapsed(125)).toBe("2:05");
    expect(formatRecordingElapsed(599)).toBe("9:59");
    expect(formatRecordingElapsed(600)).toBe("10:00");
  });

  it("warns only during the last 30 seconds", () => {
    expect(isRecordingNearLimit(569)).toBe(false);
    expect(isRecordingNearLimit(570)).toBe(true);
    expect(isRecordingNearLimit(600)).toBe(true);
    expect(recordingSecondsLeft(570)).toBe(30);
    expect(recordingSecondsLeft(700)).toBe(0);
  });
});
