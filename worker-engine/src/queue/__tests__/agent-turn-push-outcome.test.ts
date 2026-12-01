import { describe, expect, test } from "bun:test";
import type { AgentTurnJobPayload } from "../agent-turn-contract.ts";
import { deriveAgentTurnPushOutcome } from "../agent-turn-push-outcome.ts";

const payload = (overrides: Partial<AgentTurnJobPayload> = {}): AgentTurnJobPayload => ({
  sessionId: "session",
  taskId: "task",
  messageId: "message",
  ...overrides,
});

describe("deriveAgentTurnPushOutcome", () => {
  test.each([
    ["needs_work", { needsWork: true }, "needs_input"],
    ["operational failure", { operationalFailure: true }, "failed"],
    ["last successful user turn", {}, "finished"],
    ["interrupted", { interrupted: true }, null],
    ["queued repair", { queuedContinuation: true }, null],
  ] as const)("classifies %s without reading error text", (_name, overrides, expected) => {
    expect(
      deriveAgentTurnPushOutcome({
        payload: payload(),
        operationalFailure: false,
        needsWork: false,
        interrupted: false,
        queuedContinuation: false,
        ...overrides,
      }),
    ).toBe(expected);
  });

  test.each([
    ["scheduled execution", payload({ scheduledRunExecutionId: "scheduled" })],
    ["server prompt", payload({ serverPrompt: "internal" })],
    ["empty server prompt flag", payload({ serverPrompt: "" })],
    ["server follow-up", payload({ serverFollowUp: { kind: "presentation_repair", attempt: 1 } })],
  ] as const)("suppresses %s even when another terminal cause exists", (_name, candidate) => {
    expect(
      deriveAgentTurnPushOutcome({
        payload: candidate,
        operationalFailure: true,
        needsWork: false,
        interrupted: false,
        queuedContinuation: false,
      }),
    ).toBeNull();
  });
});
