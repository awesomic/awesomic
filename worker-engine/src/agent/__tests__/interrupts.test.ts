import { describe, expect, test } from "bun:test";
import { createAgentInterruptRegistry, SessionStopUnwindingError } from "@/agent/interrupts.ts";

describe("task turn interrupts", () => {
  test("one Stop aborts every overlapping owner of the same session handoff", () => {
    const registry = createAgentInterruptRegistry();
    const releasing = new AbortController();
    const reclaimed = new AbortController();
    const unregisterReleasing = registry.registerTaskTurn("task-1", "session-1", releasing, Promise.resolve());
    const unregisterReclaimed = registry.registerTaskTurn("task-1", "session-1", reclaimed, Promise.resolve());

    expect(registry.interrupt("session-1")).toBe(true);
    expect(releasing.signal.aborted).toBe(true);
    expect(reclaimed.signal.aborted).toBe(true);
    unregisterReleasing?.();
    unregisterReclaimed?.();
  });

  test("a Stop fences a claimant that registers before the releasing owner settles", () => {
    const registry = createAgentInterruptRegistry();
    const releasing = new AbortController();
    const unregisterReleasing = registry.registerTaskTurn("task-1", "session-1", releasing, Promise.resolve());
    expect(registry.interrupt("session-1")).toBe(true);

    const lateClaimant = new AbortController();
    expect(registry.registerTaskTurn("task-1", "session-1", lateClaimant, Promise.resolve())).toBeNull();
    expect(lateClaimant.signal.aborted).toBe(true);

    unregisterReleasing?.();
    const nextUserTurn = new AbortController();
    const unregisterNext = registry.registerTaskTurn("task-1", "session-1", nextUserTurn, Promise.resolve());
    expect(unregisterNext).not.toBeNull();
    expect(nextUserTurn.signal.aborted).toBe(false);
    unregisterNext?.();
  });

  test("a queued follow-up waits for the stopped turn to unregister instead of inheriting its Stop", () => {
    const registry = createAgentInterruptRegistry();
    const unregisterStopped = registry.registerTaskTurn(
      "task-1",
      "session-1",
      new AbortController(),
      Promise.resolve(),
    );
    expect(registry.interrupt("session-1")).toBe(true);

    const tooEarly = new AbortController();
    expect(() =>
      registry.registerTaskTurn("task-1", "session-1", tooEarly, Promise.resolve(), { waitForStoppedTurn: true }),
    ).toThrow(SessionStopUnwindingError);
    expect(tooEarly.signal.aborted).toBe(false);

    unregisterStopped?.();
    const followUp = new AbortController();
    const unregisterFollowUp = registry.registerTaskTurn("task-1", "session-1", followUp, Promise.resolve(), {
      waitForStoppedTurn: true,
    });
    expect(unregisterFollowUp).not.toBeNull();
    expect(followUp.signal.aborted).toBe(false);
    unregisterFollowUp?.();
  });

  test("drains synchronously, commits successful deletion, and rejects late registration", async () => {
    const registry = createAgentInterruptRegistry();
    const controller = new AbortController();
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const registration = registry.registerTaskTurn("task-1", "session-1", controller, settled);
    expect(registration).not.toBeNull();

    let completed = false;
    const token = registry.beginTaskDrain("task-1", ["session-1"]);
    const drain = token.drained.then(() => {
      completed = true;
    });

    expect(controller.signal.aborted).toBe(true);
    expect(completed).toBe(false);

    const lateController = new AbortController();
    expect(() => registry.registerTaskTurn("task-1", "session-late", lateController, Promise.resolve())).toThrow(
      "task deletion is draining active turns",
    );
    expect(lateController.signal.aborted).toBe(true);

    settle();
    await drain;
    expect(completed).toBe(true);
    token.commit();

    const committedLateController = new AbortController();
    expect(
      registry.registerTaskTurn("task-1", "session-after-commit", committedLateController, Promise.resolve()),
    ).toBeNull();
    expect(committedLateController.signal.aborted).toBe(true);
    registration?.();
  });

  test("releases task and session admission after delete failure", async () => {
    const registry = createAgentInterruptRegistry();
    const unrelatedController = new AbortController();
    const unrelatedRegistration = registry.registerTaskTurn(
      "task-2",
      "session-2",
      unrelatedController,
      Promise.resolve(),
    );

    const token = registry.beginTaskDrain("task-1", ["session-1"]);
    await token.drained;
    expect(unrelatedController.signal.aborted).toBe(false);

    const blockedController = new AbortController();
    expect(() => registry.registerTaskTurn("task-1", "session-late", blockedController, Promise.resolve())).toThrow(
      "task deletion is draining active turns",
    );
    expect(blockedController.signal.aborted).toBe(true);

    token.release();
    const retriedController = new AbortController();
    const retriedRegistration = registry.registerTaskTurn("task-1", "session-1", retriedController, Promise.resolve());
    expect(retriedRegistration).not.toBeNull();
    expect(retriedController.signal.aborted).toBe(false);
    retriedRegistration?.();
    unrelatedRegistration?.();
  });

  test("bounds committed tombstones while transient drain state is always released", async () => {
    const registry = createAgentInterruptRegistry({ maxCommittedTaskTombstones: 2 });
    for (const taskId of ["task-1", "task-2", "task-3"]) {
      const token = registry.beginTaskDrain(taskId, []);
      await token.drained;
      token.commit();
    }

    const evictedController = new AbortController();
    const evictedRegistration = registry.registerTaskTurn(
      "task-1",
      "session-old",
      evictedController,
      Promise.resolve(),
    );
    expect(evictedRegistration).not.toBeNull();
    expect(evictedController.signal.aborted).toBe(false);
    evictedRegistration?.();

    const retainedController = new AbortController();
    expect(registry.registerTaskTurn("task-3", "session-new", retainedController, Promise.resolve())).toBeNull();
    expect(retainedController.signal.aborted).toBe(true);
  });
});

describe("provider-account turn interrupts", () => {
  test("disconnect aborts every active account turn with the frozen reason and waits for cleanup", async () => {
    const registry = createAgentInterruptRegistry();
    const controller = new AbortController();
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    registry.registerProviderAccount("account-1", controller, settled);

    let completed = false;
    const interrupt = registry.interruptProviderAccount("account-1").then((count) => {
      completed = true;
      return count;
    });
    expect(controller.signal.reason).toMatchObject({ code: "disconnected_mid_turn" });
    expect(completed).toBe(false);
    settle();
    expect(await interrupt).toBe(1);
    expect(completed).toBe(true);
  });
});
