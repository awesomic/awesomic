import { describe, expect, test } from "bun:test";
import {
  CHAT_SANDBOX_IDLE_DESTROY_MS,
  decideTaskSandboxIdleParking,
  hasTaskSandboxIdleExpired,
} from "../task-sandbox-idle-eligibility.ts";

const ready = {
  phase: "settled" as const,
  durableReceiptPersisted: true,
  durableTerminalSettlement: true,
  providerProcessContained: true,
  providerAuthContained: true,
};

describe("task sandbox idle eligibility", () => {
  test("uses one code-owned 10-minute window with an exact boundary", () => {
    expect(CHAT_SANDBOX_IDLE_DESTROY_MS).toBe(10 * 60 * 1_000);
    expect(hasTaskSandboxIdleExpired({ idleSinceMs: 1_000, nowMs: 1_000 + CHAT_SANDBOX_IDLE_DESTROY_MS - 1 })).toBe(
      false,
    );
    expect(hasTaskSandboxIdleExpired({ idleSinceMs: 1_000, nowMs: 1_000 + CHAT_SANDBOX_IDLE_DESTROY_MS })).toBe(true);
  });

  test("parks only after the receipt, terminal settlement, process, and auth boundaries", () => {
    expect(decideTaskSandboxIdleParking(ready)).toEqual({ action: "park" });

    for (const retained of [
      { phase: "running" as const },
      { phase: "settling" as const },
      { phase: "reconnecting" as const },
      { durableReceiptPersisted: false },
      { durableTerminalSettlement: false },
    ]) {
      expect(decideTaskSandboxIdleParking({ ...ready, ...retained }).action).toBe("retain");
    }
    for (const contained of [{ providerProcessContained: false }, { providerAuthContained: false }]) {
      expect(decideTaskSandboxIdleParking({ ...ready, ...contained }).action).toBe("contain");
    }
  });

  test("running, settlement-only recovery, and reconnecting never become idle-destroy eligible", () => {
    expect(decideTaskSandboxIdleParking({ ...ready, phase: "running" })).toEqual({
      action: "retain",
      reason: "turn_running",
    });
    expect(decideTaskSandboxIdleParking({ ...ready, phase: "settling" })).toEqual({
      action: "retain",
      reason: "settlement_owed",
    });
    expect(decideTaskSandboxIdleParking({ ...ready, phase: "reconnecting" })).toEqual({
      action: "retain",
      reason: "reconnect_active",
    });
  });

  test("provider process or auth uncertainty requires containment and is never recovery-retained", () => {
    expect(decideTaskSandboxIdleParking({ ...ready, providerProcessContained: false })).toEqual({
      action: "contain",
      reason: "provider_process_uncontained",
    });
    expect(decideTaskSandboxIdleParking({ ...ready, providerAuthContained: false })).toEqual({
      action: "contain",
      reason: "provider_auth_uncontained",
    });
  });
});
