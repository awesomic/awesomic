import { type DurableTurnRetryDecision, durableTurnRetryDecision } from "@/queue/turn-failure.ts";
import type { TurnFailureStore } from "@/queue/turn-failure-store.ts";

interface RetryAttemptIdentity {
  sessionId: string;
  messageId: string;
  failedAttemptIndex: number;
}

interface PersistRetryAttemptInput extends RetryAttemptIdentity {
  failureClass: Parameters<TurnFailureStore["recordFailure"]>[3];
}

const missingStoreDecision = (): DurableTurnRetryDecision => ({
  allowed: false,
  reason: "failure_class_missing",
});

/** Owns durable retry persistence and admission outside the queue worker loop. */
export function createTurnRetryCoordinator(store: TurnFailureStore | null) {
  async function admit(input: RetryAttemptIdentity): Promise<DurableTurnRetryDecision> {
    if (!store) return missingStoreDecision();
    const evidence = await store.loadEvidence(input.sessionId, input.messageId);
    return durableTurnRetryDecision(evidence, input.failedAttemptIndex);
  }

  return {
    async inspectDelivery(input: RetryAttemptIdentity): Promise<DurableTurnRetryDecision | null> {
      if (!store) return null;
      const evidence = await store.loadEvidence(input.sessionId, input.messageId);
      if (!evidence.hasFailureMarker) return null;
      return durableTurnRetryDecision(evidence, input.failedAttemptIndex);
    },

    async persistAndAdmit(input: PersistRetryAttemptInput): Promise<DurableTurnRetryDecision> {
      if (!store) return missingStoreDecision();
      const recorded = await store.recordFailure(
        input.sessionId,
        input.messageId,
        input.failedAttemptIndex,
        input.failureClass,
      );
      if (!recorded) return { allowed: false, reason: "trigger_message_missing" };
      return admit(input);
    },
  };
}
