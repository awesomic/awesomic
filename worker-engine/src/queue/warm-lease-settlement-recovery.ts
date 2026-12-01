import { type AcquiredChat, type AcquiredSandbox, releaseChatSandbox } from "@/sandbox/lifecycle.ts";
import type { SandboxWarmLeaseManager } from "@/sandbox/warm-lease.ts";
import { acquireSettlementSandbox, type SettlementSandboxCheckoutInput } from "./settlement-sandbox-checkout.ts";

/**
 * Reuse a manager-retained no-token handle for settlement-only redelivery.
 * The fallback remains the provider-free task-name acquisition.
 */
export function createWarmLeaseSettlementRecovery(input: {
  manager: SandboxWarmLeaseManager;
  sessionId: string;
  taskId: string;
}) {
  let retained = false;
  let finalized = false;

  const settlementFacts = {
    phase: "settled" as const,
    durableReceiptPersisted: true,
    durableTerminalSettlement: true,
    providerProcessContained: true,
    providerAuthContained: true,
  };

  const abortRetained = async (): Promise<void> => {
    if (!retained || finalized) return;
    const outcome = await input.manager.abortDeferredSettlement?.({
      sessionId: input.sessionId,
      taskId: input.taskId,
    });
    if (outcome !== "deferred" && outcome !== "not_owned") {
      throw new Error(`Failed settlement recovery retained an indeterminate task sandbox: ${String(outcome)}`);
    }
    retained = false;
  };

  return {
    async acquire(checkout: SettlementSandboxCheckoutInput): Promise<AcquiredSandbox> {
      const adopted = await input.manager.checkoutDeferredSettlement?.({
        sessionId: input.sessionId,
        taskId: input.taskId,
      });
      if (adopted) {
        retained = true;
        return adopted;
      }
      return acquireSettlementSandbox(checkout);
    },
    async release(acquired: AcquiredSandbox, options: { permanent: boolean }): Promise<void> {
      if (retained) {
        if (!options.permanent) return;
        const outcome = await input.manager.finishDeferredSettlement?.(
          { sessionId: input.sessionId, taskId: input.taskId },
          settlementFacts,
          { permanent: true },
        );
        if (outcome !== "destroyed") {
          throw new Error(`Permanent settlement did not destroy the retained task sandbox: ${String(outcome)}`);
        }
        retained = false;
        finalized = true;
        return;
      }
      await releaseChatSandbox(acquired as AcquiredChat, options);
    },
    async finishRetained(): Promise<void> {
      if (!retained) return;
      const outcome = await input.manager.finishDeferredSettlement?.(
        { sessionId: input.sessionId, taskId: input.taskId },
        settlementFacts,
      );
      if (outcome !== "parked" && outcome !== "destroyed") {
        try {
          await abortRetained();
        } catch (abortError) {
          throw new AggregateError(
            [abortError],
            `Durable settlement did not terminalize the retained task sandbox: ${String(outcome)}`,
          );
        }
        throw new Error(`Durable settlement did not terminalize the retained task sandbox: ${String(outcome)}`);
      }
      finalized = true;
    },
    abortRetained,
    get retained(): boolean {
      return retained;
    },
  };
}
