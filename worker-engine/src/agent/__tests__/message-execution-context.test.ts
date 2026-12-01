import { describe, expect, test } from "bun:test";
import {
  AGENT_MESSAGE_ACCEPTED_RESPONSE_QUEUED_FIELD,
  AGENT_MESSAGE_EXECUTION_CONTEXT_FIELD,
  AGENT_MESSAGE_PAYER_TEAM_FIELD,
  isValidAgentModelId,
  parseAgentMessageExecutionContext,
} from "../message-execution-context.ts";

const TEAM_ID = "00000000-0000-4000-8000-0000000000a1";

describe("agent message execution context", () => {
  test("parses every persisted execution override", () => {
    expect(
      parseAgentMessageExecutionContext({
        [AGENT_MESSAGE_EXECUTION_CONTEXT_FIELD]: {
          provider: "codex",
          model: "gpt-5.5",
          imageModel: "openai/gpt-5-image",
          videoModel: "kwaivgi/kling-v3.0-pro",
          reasoningEffort: "xhigh",
          studioMediaPolicy: { kind: "standard" },
          [AGENT_MESSAGE_PAYER_TEAM_FIELD]: TEAM_ID,
          [AGENT_MESSAGE_ACCEPTED_RESPONSE_QUEUED_FIELD]: true,
        },
      }),
    ).toEqual({
      provider: "codex",
      model: "gpt-5.5",
      imageModel: "openai/gpt-5-image",
      videoModel: "kwaivgi/kling-v3.0-pro",
      reasoningEffort: "xhigh",
      studioMediaPolicy: { kind: "standard" },
      [AGENT_MESSAGE_PAYER_TEAM_FIELD]: TEAM_ID,
      [AGENT_MESSAGE_ACCEPTED_RESPONSE_QUEUED_FIELD]: true,
    });
  });

  test("keeps the admitted paying team only as a team id", () => {
    // Every usage writer reads it back as the team the turn is billed to (`turn-payer-team.ts`).
    for (const payerTeamId of ["not-a-team", 42, null, ""]) {
      expect(() =>
        parseAgentMessageExecutionContext({
          [AGENT_MESSAGE_EXECUTION_CONTEXT_FIELD]: {
            provider: "claude",
            [AGENT_MESSAGE_PAYER_TEAM_FIELD]: payerTeamId,
          },
        }),
      ).toThrow("invalid persisted agent message execution context");
    }
    expect(AGENT_MESSAGE_PAYER_TEAM_FIELD).toBe("payerTeamId");
  });

  test("strictly validates the nested server-owned Studio media policy", () => {
    for (const studioMediaPolicy of [{ kind: "cursor_free" }, { kind: "standard", provider: "cursor" }, "standard"]) {
      expect(() =>
        parseAgentMessageExecutionContext({
          [AGENT_MESSAGE_EXECUTION_CONTEXT_FIELD]: { provider: "cursor", studioMediaPolicy },
        }),
      ).toThrow("invalid persisted agent message execution context");
    }
  });

  test("distinguishes legacy rows from malformed persisted context", () => {
    expect(parseAgentMessageExecutionContext({ type: "message" })).toBeUndefined();
    expect(() =>
      parseAgentMessageExecutionContext({
        [AGENT_MESSAGE_EXECUTION_CONTEXT_FIELD]: { provider: "codex", reasoningEffort: "max" },
      }),
    ).toThrow("invalid persisted agent message execution context");
    expect(() =>
      parseAgentMessageExecutionContext({
        [AGENT_MESSAGE_EXECUTION_CONTEXT_FIELD]: {
          provider: "codex",
          [AGENT_MESSAGE_ACCEPTED_RESPONSE_QUEUED_FIELD]: "yes",
        },
      }),
    ).toThrow("invalid persisted agent message execution context");
  });

  test("uses one bounded model-id syntax contract for every persisted model field", () => {
    expect(isValidAgentModelId("openai/gpt-5.6[fast]")).toBe(true);
    for (const field of ["model", "imageModel", "videoModel"]) {
      expect(() =>
        parseAgentMessageExecutionContext({
          [AGENT_MESSAGE_EXECUTION_CONTEXT_FIELD]: { provider: "codex", [field]: "bad model!" },
        }),
      ).toThrow("invalid persisted agent message execution context");
      expect(() =>
        parseAgentMessageExecutionContext({
          [AGENT_MESSAGE_EXECUTION_CONTEXT_FIELD]: { provider: "codex", [field]: "x".repeat(129) },
        }),
      ).toThrow("invalid persisted agent message execution context");
    }
  });
});
