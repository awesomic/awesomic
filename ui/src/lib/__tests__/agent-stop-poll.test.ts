import { describe, expect, it } from "bun:test";
import type { AgentSessionStatus } from "@/api/agent-session";
import { waitForAgentSessionToStop } from "../agent-stop-poll";

type Session = { sessionId: string | null; status: AgentSessionStatus | null };

// A fake clock that advances by `pollMs` on every sleep, so the deadline is
// reached deterministically without real timers.
function fakeClock() {
  let nowMs = 0;
  return {
    now: () => nowMs,
    sleep: async (ms: number) => {
      nowMs += ms;
    },
  };
}

describe("waitForAgentSessionToStop", () => {
  it("returns the terminal status once the session stops running", async () => {
    const statuses: Session[] = [
      { sessionId: "s1", status: "running" },
      { sessionId: "s1", status: "running" },
      { sessionId: "s1", status: "idle" },
    ];
    let call = 0;
    const clock = fakeClock();

    const result = await waitForAgentSessionToStop("task", "s1", {
      getSession: async () => statuses[Math.min(call++, statuses.length - 1)],
      pollMs: 250,
      timeoutMs: 8_000,
      now: clock.now,
      sleep: clock.sleep,
    });

    expect(result).toBe("idle");
    expect(call).toBe(3);
  });

  it("returns the new status when the session id is swapped mid-poll", async () => {
    const clock = fakeClock();
    const result = await waitForAgentSessionToStop("task", "s1", {
      getSession: async () => ({ sessionId: "s2", status: "running" }),
      now: clock.now,
      sleep: clock.sleep,
    });
    // Different session id -> treated as stopped; returns that session's status.
    expect(result).toBe("running");
  });

  it("returns null when the session is still running at the deadline", async () => {
    const clock = fakeClock();
    let calls = 0;
    const result = await waitForAgentSessionToStop("task", "s1", {
      getSession: async () => {
        calls += 1;
        return { sessionId: "s1", status: "running" };
      },
      pollMs: 250,
      timeoutMs: 1_000,
      now: clock.now,
      sleep: clock.sleep,
    });

    expect(result).toBeNull();
    // 1000ms / 250ms poll = 4 iterations before the deadline elapses.
    expect(calls).toBe(4);
  });
});
