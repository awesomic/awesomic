import { AgentTurnAdmissionStartingError } from "../shared/errors.ts";

export interface AgentTurnStartupReadiness {
  assertReady(): void;
  isReady(): boolean;
  waitUntilReady(): Promise<void>;
}

export interface AgentTurnStartupAdmission {
  assertCanEnqueue(): void;
  isReady(): boolean;
  startWhenReady(): Promise<boolean>;
}

export function createAgentTurnStartupAdmission(input: {
  /** True from the first shutdown signal: the worker must never start after it. */
  isShuttingDown(): boolean;
  /**
   * True once shutdown stops accepting new turns. It trails `isShuttingDown`
   * while in-flight turns get their grace, so a message sent then is queued
   * for the next worker instead of refused.
   */
  isEnqueueClosed(): boolean;
  readiness: AgentTurnStartupReadiness | null;
  startWorker(): void;
}): AgentTurnStartupAdmission {
  let workerStarted = false;

  return {
    assertCanEnqueue() {
      if (input.isEnqueueClosed()) throw new Error("Agent turn admission is closed for shutdown");
      if (!workerStarted) throw new AgentTurnAdmissionStartingError();
      input.readiness?.assertReady();
    },
    isReady: () => (input.readiness?.isReady() ?? true) && workerStarted,
    async startWhenReady() {
      await input.readiness?.waitUntilReady();
      if (input.isShuttingDown()) return false;
      input.startWorker();
      workerStarted = true;
      return true;
    },
  };
}
