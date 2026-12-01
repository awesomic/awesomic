import { describe, expect, test } from "bun:test";
import { NativePushMutationCoordinator } from "../native-push-rotation";

describe("NativePushMutationCoordinator", () => {
  test("serializes rapid rotations and retires every superseded token", async () => {
    const calls: string[] = [];
    const queue = new NativePushMutationCoordinator(
      async (token, hidePreview) => void calls.push(`bind:${token}:${hidePreview}`),
      async (token) => void calls.push(`delete:${token}`),
    );
    await queue.reconcile(
      async () => "A",
      false,
      () => true,
    );
    await Promise.all([
      queue.reconcile(
        async () => "B",
        true,
        () => true,
      ),
      queue.reconcile(
        async () => "C",
        false,
        () => true,
      ),
    ]);
    expect(calls).toEqual(["bind:A:false", "bind:B:true", "delete:A", "bind:C:false", "delete:B"]);
    expect(queue.snapshot()).toEqual({ currentToken: "C", retirementDebt: [], closed: false });
  });

  test("lets a newer privacy bind win after older rotation work", async () => {
    const calls: string[] = [];
    let releaseRotation: (() => void) | undefined;
    const queue = new NativePushMutationCoordinator(
      async (token, hidePreview) => void calls.push(`bind:${token}:${hidePreview}`),
      async () => {},
    );
    const rotation = queue.reconcile(
      () => new Promise((resolve) => (releaseRotation = () => resolve("rotated-token"))),
      false,
      () => true,
    );
    const privacy = queue.reconcile(
      async () => "rotated-token",
      true,
      () => true,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    releaseRotation?.();
    await Promise.all([rotation, privacy]);
    expect(calls).toEqual(["bind:rotated-token:false", "bind:rotated-token:true"]);
  });

  test("close synchronously blocks new binds, drains an active bind, then retires it", async () => {
    const calls: string[] = [];
    let releaseBind: (() => void) | undefined;
    const queue = new NativePushMutationCoordinator(
      async (token) => {
        calls.push(`bind:${token}`);
        await new Promise<void>((resolve) => (releaseBind = resolve));
      },
      async (token) => void calls.push(`delete:${token}`),
    );
    const bind = queue.reconcile(
      async () => "A",
      false,
      () => true,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    const close = queue.close(async () => "A");
    await expect(
      queue.reconcile(
        async () => "B",
        false,
        () => true,
      ),
    ).rejects.toThrow("retired");
    releaseBind?.();
    await expect(bind).resolves.toBe(false);
    await close;
    expect(calls).toEqual(["bind:A", "delete:A"]);
    expect(queue.snapshot()).toEqual({ currentToken: null, retirementDebt: [], closed: true });
  });

  test("recovers after a rejected job and preserves retirement debt until retry", async () => {
    let failBind = true;
    let failDelete = true;
    const calls: string[] = [];
    const queue = new NativePushMutationCoordinator(
      async (token) => {
        calls.push(`bind:${token}`);
        if (failBind) {
          failBind = false;
          throw new Error("offline");
        }
      },
      async (token) => {
        calls.push(`delete:${token}`);
        if (failDelete) {
          failDelete = false;
          throw new Error("offline");
        }
      },
    );
    await expect(
      queue.reconcile(
        async () => "A",
        false,
        () => true,
      ),
    ).rejects.toThrow("offline");
    await queue.reconcile(
      async () => "A",
      false,
      () => true,
    );
    await queue.reconcile(
      async () => "B",
      false,
      () => true,
    );
    expect(queue.snapshot().retirementDebt).toEqual(["A"]);
    await queue.reconcile(
      async () => "B",
      true,
      () => true,
    );
    expect(queue.snapshot().retirementDebt).toEqual([]);
    expect(calls).toEqual(["bind:A", "bind:A", "bind:B", "delete:A", "bind:B", "delete:A"]);
  });

  test("retires an ambiguously committed bind before closing the rotated token", async () => {
    const calls: string[] = [];
    const queue = new NativePushMutationCoordinator(
      async (token) => {
        calls.push(`bind:${token}`);
        if (token === "A") throw new Error("response lost after commit");
      },
      async (token) => void calls.push(`delete:${token}`),
    );

    await expect(
      queue.reconcile(
        async () => "A",
        false,
        () => true,
      ),
    ).rejects.toThrow("response lost");
    await expect(
      queue.reconcile(
        async () => "B",
        false,
        () => true,
      ),
    ).resolves.toBe(true);
    expect(calls).toEqual(["bind:A", "bind:B", "delete:A"]);
    await queue.close(async () => "B");
    expect(calls).toEqual(["bind:A", "bind:B", "delete:A", "delete:B"]);
  });

  test("uses tracked tokens when a synchronous plugin read fails during close", async () => {
    const calls: string[] = [];
    const queue = new NativePushMutationCoordinator(
      async (token) => void calls.push(`bind:${token}`),
      async (token) => void calls.push(`delete:${token}`),
    );
    await queue.reconcile(
      async () => "A",
      false,
      () => true,
    );

    await queue.close(() => {
      throw new Error("bridge unavailable");
    });
    expect(calls).toEqual(["bind:A", "delete:A"]);
  });

  test("uses tracked tokens when an asynchronous plugin read rejects, but surfaces an unknown-token read failure", async () => {
    const calls: string[] = [];
    const known = new NativePushMutationCoordinator(
      async (token) => void calls.push(`bind:${token}`),
      async (token) => void calls.push(`delete:${token}`),
    );
    await known.reconcile(
      async () => "A",
      false,
      () => true,
    );
    await known.close(async () => Promise.reject(new Error("bridge unavailable")));
    expect(calls).toEqual(["bind:A", "delete:A"]);

    const unknown = new NativePushMutationCoordinator(
      async () => {},
      async () => {},
    );
    await expect(unknown.close(async () => Promise.reject(new Error("bridge unavailable")))).rejects.toThrow(
      "bridge unavailable",
    );
  });
});
