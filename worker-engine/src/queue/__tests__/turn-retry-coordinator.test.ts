import { describe, expect, test } from "bun:test";
import type { TurnFailureStore } from "@/queue/turn-failure-store.ts";
import { createTurnRetryCoordinator } from "@/queue/turn-retry-coordinator.ts";

describe("createTurnRetryCoordinator", () => {
  test("rejects a delayed retry when a newer user message invalidated its trigger", async () => {
    const store: TurnFailureStore = {
      async recordFailure() {
        return true;
      },
      async loadEvidence() {
        return {
          triggerMessageExists: false,
          hasFailureMarker: true,
          failedAttemptIndex: 1,
          failureClass: "spawn_failure",
          hasTranscriptSideEffects: false,
          hasTokenUsage: false,
        };
      },
    };

    await expect(
      createTurnRetryCoordinator(store).inspectDelivery({
        sessionId: "session-1",
        messageId: "message-1",
        failedAttemptIndex: 1,
      }),
    ).resolves.toEqual({ allowed: false, reason: "trigger_message_missing" });
  });

  test("persists before admitting the exact side-effect-free attempt", async () => {
    const order: string[] = [];
    const store: TurnFailureStore = {
      async recordFailure() {
        order.push("persist");
        return true;
      },
      async loadEvidence() {
        order.push("load");
        return {
          triggerMessageExists: true,
          hasFailureMarker: true,
          failedAttemptIndex: 2,
          failureClass: "cli_missing",
          hasTranscriptSideEffects: false,
          hasTokenUsage: false,
        };
      },
    };

    await expect(
      createTurnRetryCoordinator(store).persistAndAdmit({
        sessionId: "session-1",
        messageId: "message-1",
        failedAttemptIndex: 2,
        failureClass: "cli_missing",
      }),
    ).resolves.toEqual({ allowed: true, failureClass: "cli_missing" });
    expect(order).toEqual(["persist", "load"]);
  });
});
