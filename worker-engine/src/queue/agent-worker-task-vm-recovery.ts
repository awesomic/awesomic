import type { WorkspaceSettlementReceipt } from "@/agent/workspace-settlement-receipt.ts";
import type { AgentEventEnvelope, TaskVmRecoveryPayload } from "@/shared/types/events.ts";

export interface TaskVmRecoveryLifecycle {
  start(): Promise<void>;
  reconnected(): Promise<void>;
  replacementFailed(): void;
  recordDurableReceipt(receipt: WorkspaceSettlementReceipt): void;
  flushFailure(): Promise<void>;
}

export interface AgentWorkerTaskVmRecovery {
  createLifecycle(sessionId: string): TaskVmRecoveryLifecycle;
  hasPendingFailure(messages: readonly AgentEventEnvelope[]): boolean;
  flushPersistedFailure(
    sessionId: string,
    receipt: WorkspaceSettlementReceipt,
    observedMessages?: readonly AgentEventEnvelope[],
  ): Promise<void>;
}

/** True only while the current user turn has a durable start without a durable closure. */
export function hasPendingTaskVmRecoveryFailure(messages: readonly AgentEventEnvelope[]): boolean {
  const latestUserSeq = messages.reduce(
    (latest, message) =>
      message.content.type === "message" && message.content.role === "user" ? Math.max(latest, message.seq) : latest,
    -1,
  );
  const latestRecovery = [...messages]
    .reverse()
    .find(
      (message) =>
        message.seq > latestUserSeq &&
        message.content.type === "lifecycle" &&
        message.content.task_vm_recovery !== undefined,
    );
  const assistantContinued = messages.some(
    (message) =>
      message.seq > (latestRecovery?.seq ?? Number.MAX_SAFE_INTEGER) &&
      message.content.type === "message" &&
      message.content.role === "assistant",
  );
  if (assistantContinued) return false;
  return (
    latestRecovery?.content.type === "lifecycle" && latestRecovery.content.task_vm_recovery?.state === "reconnecting"
  );
}

/** Own one replacement episode and delay failure copy until durable receipt facts are known. */
export function createTaskVmRecoveryLifecycle(input: {
  sessionId: string;
  append(
    sessionId: string,
    state: TaskVmRecoveryPayload["state"],
    receipt?: WorkspaceSettlementReceipt | null,
  ): Promise<void>;
  warn(state: TaskVmRecoveryPayload["state"], error: unknown): void;
}): TaskVmRecoveryLifecycle {
  let active = false;
  let failurePending = false;
  let durableReceipt: WorkspaceSettlementReceipt | null = null;

  const emit = async (state: TaskVmRecoveryPayload["state"]): Promise<void> => {
    await input.append(input.sessionId, state, durableReceipt).catch((error) => input.warn(state, error));
  };

  return {
    async start(): Promise<void> {
      active = true;
      await emit("reconnecting");
    },
    async reconnected(): Promise<void> {
      await emit("reconnected");
      active = false;
    },
    replacementFailed(): void {
      if (!active) return;
      active = false;
      failurePending = true;
    },
    recordDurableReceipt(receipt: WorkspaceSettlementReceipt): void {
      durableReceipt = receipt;
    },
    async flushFailure(): Promise<void> {
      if (!failurePending) return;
      failurePending = false;
      await emit("failed");
    },
  };
}

/** Keep worker wiring for recovery lifecycle replay out of the queue hot path. */
export function createAgentWorkerTaskVmRecovery(input: {
  loadMessages(sessionId: string): Promise<readonly AgentEventEnvelope[]>;
  append(
    sessionId: string,
    state: TaskVmRecoveryPayload["state"],
    receipt?: WorkspaceSettlementReceipt | null,
  ): Promise<void>;
  warn(message: string, fields: Record<string, unknown>): void;
}): AgentWorkerTaskVmRecovery {
  return {
    hasPendingFailure: hasPendingTaskVmRecoveryFailure,
    createLifecycle: (sessionId) =>
      createTaskVmRecoveryLifecycle({
        sessionId,
        append: input.append,
        warn: (state, error) =>
          input.warn("task VM recovery lifecycle persistence failed", {
            session_id: sessionId,
            state,
            error: String(error),
          }),
      }),
    async flushPersistedFailure(sessionId, receipt, observedMessages): Promise<void> {
      const messages =
        observedMessages ??
        (await input.loadMessages(sessionId).catch((error) => {
          input.warn("task VM recovery lifecycle replay read failed", {
            session_id: sessionId,
            error: String(error),
          });
          return null;
        }));
      if (!messages || !hasPendingTaskVmRecoveryFailure(messages)) return;
      await input.append(sessionId, "failed", receipt).catch((error) => {
        input.warn("task VM recovery failure lifecycle persistence failed", {
          session_id: sessionId,
          error: String(error),
        });
      });
    },
  };
}
