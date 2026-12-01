import { describe, expect, test } from "bun:test";
import {
  BUILD_PREFLIGHT_CONFIRM_OPTION_ID,
  BUILD_PREFLIGHT_DECLINE_OPTION_ID,
  BUILD_PREFLIGHT_QUESTION_SOURCE_PREFIX,
  BUILD_PREFLIGHT_SESSION_BUDGET_USD,
  buildPreflightResumePayload,
  parseBuildPreflightQuestionSource,
  preflightDecision,
} from "../preflight-question.ts";

describe("legacy build preflight question reader", () => {
  test("round-trips pending question metadata created by an older worker", () => {
    const payload = buildPreflightResumePayload({
      messageId: "8d63d7ca-f7df-4d15-a6c7-6ad19d98f56f",
      model: "claude-fable-5",
      imageModel: "openai/gpt-5-image",
      videoModel: "openai/sora-2",
      reasoningEffort: "high",
    });
    const source = `${BUILD_PREFLIGHT_QUESTION_SOURCE_PREFIX}${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;

    expect(BUILD_PREFLIGHT_SESSION_BUDGET_USD).toBe(30);
    expect(parseBuildPreflightQuestionSource(source)).toEqual(payload);
  });

  test("fails closed on malformed durable resume metadata", () => {
    expect(parseBuildPreflightQuestionSource("studio:build-preflight:not-base64")).toBeNull();
    expect(preflightDecision([BUILD_PREFLIGHT_CONFIRM_OPTION_ID])).toBe("confirm");
    expect(preflightDecision([BUILD_PREFLIGHT_DECLINE_OPTION_ID])).toBe("decline");
    expect(() => preflightDecision([])).toThrow("exactly one build preflight decision");
  });
});
