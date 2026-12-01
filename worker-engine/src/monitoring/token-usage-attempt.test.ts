import { describe, expect, test } from "bun:test";
import {
  fusionTokenUsageOccurrenceKey,
  tokenUsageAttemptIndex,
  withTokenUsageAttemptMetadata,
} from "./token-usage-attempt.ts";

describe("token usage attempt metadata", () => {
  test("keeps a redelivery on its queue-owned attempt and advances a real retry", () => {
    expect(tokenUsageAttemptIndex(undefined)).toBe(1);
    expect(tokenUsageAttemptIndex(0)).toBe(1);
    expect(tokenUsageAttemptIndex(1)).toBe(2);
  });

  test("server-owned tuple replaces untrusted provider fields", () => {
    expect(
      withTokenUsageAttemptMetadata(
        { input_tokens: 7, message_id: "spoofed", attempt_index: 99 },
        {
          messageId: "message-1",
          attemptIndex: 2,
          occurrenceKey: "root",
        },
      ),
    ).toEqual({ input_tokens: 7, message_id: "message-1", attempt_index: 2, occurrence_key: "root" });
  });

  test("rejects malformed attempt identity before persistence", () => {
    expect(() =>
      withTokenUsageAttemptMetadata({}, { messageId: "message-1", attemptIndex: 0, occurrenceKey: "root" }),
    ).toThrow();
    expect(() => tokenUsageAttemptIndex(-1)).toThrow();
    expect(fusionTokenUsageOccurrenceKey("message-1", 7, "codex")).toBe("fusion:message-1:tag:7:codex");
    expect(() => fusionTokenUsageOccurrenceKey("", 7, "codex")).toThrow();
    expect(() => fusionTokenUsageOccurrenceKey("message-1", -1, "codex")).toThrow();
  });
});
