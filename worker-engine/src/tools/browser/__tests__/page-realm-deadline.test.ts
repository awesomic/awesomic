import { describe, expect, test } from "bun:test";
import {
  cleanupPlaywrightContext,
  PageRealmDeadlineError,
  runCleanupWithDeadline,
  runPageRealmCallWithDeadline,
} from "../page-realm-deadline.ts";

/**
 * `page.evaluate` carries no Playwright timeout, so an artifact-controlled page
 * that stops yielding leaves the call pending forever. Every other step on the
 * capture path inherits a bound; this runner is the bound for the ones that do
 * not.
 */
describe("runPageRealmCallWithDeadline", () => {
  test("returns the evaluated value when the call settles in time", async () => {
    let terminated = 0;
    const height = await runPageRealmCallWithDeadline({
      operation: "page height measurement",
      run: async () => 4200,
      terminate: async () => {
        terminated += 1;
      },
      deadlineMs: 5_000,
    });

    expect(height).toBe(4200);
    expect(terminated).toBe(0);
  });

  test("terminates the page and throws when the call never settles", async () => {
    let terminated = 0;
    const startedAt = Date.now();

    await expect(
      runPageRealmCallWithDeadline({
        operation: "page height measurement",
        run: () => new Promise<number>(() => {}),
        terminate: async () => {
          terminated += 1;
        },
        deadlineMs: 25,
      }),
    ).rejects.toBeInstanceOf(PageRealmDeadlineError);

    expect(terminated).toBe(1);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  test("names the operation and the deadline so a tool error is diagnosable", async () => {
    const attempt = runPageRealmCallWithDeadline({
      operation: "page height measurement",
      run: () => new Promise<number>(() => {}),
      terminate: async () => undefined,
      deadlineMs: 25,
    });

    await expect(attempt).rejects.toThrow(/page height measurement/);
    await expect(attempt).rejects.toThrow(/25ms host deadline/);
  });

  test("a failing call surfaces its own error rather than a deadline", async () => {
    let terminated = 0;
    await expect(
      runPageRealmCallWithDeadline({
        operation: "page height measurement",
        run: async () => {
          throw new Error("navigation destroyed the page");
        },
        terminate: async () => {
          terminated += 1;
        },
        deadlineMs: 5_000,
      }),
    ).rejects.toThrow("navigation destroyed the page");
    expect(terminated).toBe(0);
  });

  test("a termination that itself fails still reports the deadline", async () => {
    await expect(
      runPageRealmCallWithDeadline({
        operation: "page height measurement",
        run: () => new Promise<number>(() => {}),
        terminate: async () => {
          throw new Error("target already closed");
        },
        deadlineMs: 25,
      }),
    ).rejects.toBeInstanceOf(PageRealmDeadlineError);
  });

  test("a termination that never settles cannot turn the deadline into another hang", async () => {
    const startedAt = Date.now();
    await expect(
      runPageRealmCallWithDeadline({
        operation: "page height measurement",
        run: () => new Promise<number>(() => {}),
        terminate: () => new Promise(() => {}),
        deadlineMs: 10,
        cleanupDeadlineMs: 15,
      }),
    ).rejects.toBeInstanceOf(PageRealmDeadlineError);

    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });

  test("a value that arrives after the deadline does not resurrect the call", async () => {
    let terminated = 0;
    const attempt = runPageRealmCallWithDeadline({
      operation: "page height measurement",
      run: async () => {
        await Bun.sleep(80);
        return 1;
      },
      terminate: async () => {
        terminated += 1;
      },
      deadlineMs: 20,
    });

    await expect(attempt).rejects.toBeInstanceOf(PageRealmDeadlineError);
    await Bun.sleep(120);
    expect(terminated).toBe(1);
  });
});

describe("runCleanupWithDeadline", () => {
  test("reports a never-settling Playwright close as timed out", async () => {
    await expect(runCleanupWithDeadline(() => new Promise(() => {}), 10)).resolves.toBe("timed_out");
  });

  test("distinguishes a rejected close from a completed close", async () => {
    await expect(runCleanupWithDeadline(async () => undefined, 100)).resolves.toBe("completed");
    await expect(
      runCleanupWithDeadline(async () => {
        throw new Error("transport closed");
      }, 100),
    ).resolves.toBe("failed");
  });

  test("a stuck context is bounded and invalidates its exact browser", async () => {
    let invalidations = 0;
    await expect(
      cleanupPlaywrightContext({
        closeContext: () => new Promise(() => {}),
        invalidateBrowser: async () => {
          invalidations += 1;
          return "completed";
        },
        deadlineMs: 10,
      }),
    ).resolves.toEqual({ context: "timed_out", browser: "completed" });
    expect(invalidations).toBe(1);
  });

  test("a clean context close keeps its browser available", async () => {
    let invalidations = 0;
    await expect(
      cleanupPlaywrightContext({
        closeContext: async () => undefined,
        invalidateBrowser: async () => {
          invalidations += 1;
          return "completed";
        },
      }),
    ).resolves.toEqual({ context: "completed", browser: null });
    expect(invalidations).toBe(0);
  });
});
