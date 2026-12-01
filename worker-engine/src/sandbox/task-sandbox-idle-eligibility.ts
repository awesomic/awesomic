/**
 * How long a chat or project VM stays up after the last turn ends. Its memory
 * is billed for every idle minute; a person back later than this waits for a
 * fresh computer (the Drive keeps the files).
 */
export const CHAT_SANDBOX_IDLE_DESTROY_MS = 10 * 60 * 1_000;

export type TaskSandboxLifecyclePhase = "running" | "settling" | "reconnecting" | "settled";

export interface TaskSandboxIdleParkingFacts {
  phase: TaskSandboxLifecyclePhase;
  durableReceiptPersisted: boolean;
  durableTerminalSettlement: boolean;
  providerProcessContained: boolean;
  providerAuthContained: boolean;
}

export type TaskSandboxIdleParkingDecision =
  | { action: "park" }
  | {
      action: "retain";
      reason:
        | "turn_running"
        | "settlement_owed"
        | "reconnect_active"
        | "receipt_not_persisted"
        | "terminal_settlement_incomplete";
    }
  | {
      action: "contain";
      reason: "provider_process_uncontained" | "provider_auth_uncontained";
    };

export function decideTaskSandboxIdleParking(input: TaskSandboxIdleParkingFacts): TaskSandboxIdleParkingDecision {
  if (!input.providerProcessContained) return { action: "contain", reason: "provider_process_uncontained" };
  if (!input.providerAuthContained) return { action: "contain", reason: "provider_auth_uncontained" };
  if (input.phase === "running") return { action: "retain", reason: "turn_running" };
  if (input.phase === "settling") return { action: "retain", reason: "settlement_owed" };
  if (input.phase === "reconnecting") return { action: "retain", reason: "reconnect_active" };
  if (!input.durableReceiptPersisted) return { action: "retain", reason: "receipt_not_persisted" };
  if (!input.durableTerminalSettlement) return { action: "retain", reason: "terminal_settlement_incomplete" };
  return { action: "park" };
}

export function hasTaskSandboxIdleExpired(input: { idleSinceMs: number; nowMs: number }): boolean {
  if (!Number.isFinite(input.idleSinceMs) || !Number.isFinite(input.nowMs)) return true;
  return input.nowMs - input.idleSinceMs >= CHAT_SANDBOX_IDLE_DESTROY_MS;
}
