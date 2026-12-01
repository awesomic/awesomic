import { describe, expect, test } from "bun:test";
import { resolveAgentTurnStartedAtMs } from "../agent-turn-timing";

describe("resolveAgentTurnStartedAtMs", () => {
  test("prefers the local send clock over persisted and runtime timestamps", () => {
    expect(
      resolveAgentTurnStartedAtMs({
        sentAtMs: 1_500,
        userCreatedAt: "2026-07-28T10:35:00.000Z",
        fallbackStartedAtMs: 3_000,
      }),
    ).toBe(1_500);
  });

  test("falls back through persisted user time to the runtime timestamp", () => {
    const userTime = "2026-07-28T10:35:00.000Z";
    expect(resolveAgentTurnStartedAtMs({ userCreatedAt: userTime, fallbackStartedAtMs: 3_000 })).toBe(
      Date.parse(userTime),
    );
    expect(resolveAgentTurnStartedAtMs({ userCreatedAt: "invalid", fallbackStartedAtMs: 3_000 })).toBe(3_000);
  });
});
