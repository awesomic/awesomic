import { describe, expect, jest, test } from "bun:test";
import type { Browser } from "playwright-core";
import { PLAYWRIGHT_CLEANUP_DEADLINE_MS } from "../browser/page-realm-deadline.ts";
import {
  CHROMIUM_LAUNCH_TIMEOUT_MS,
  createSharedHeadlessChromium,
  SHARED_CHROMIUM_TERMINAL_CLOSE_DEADLINE_MS,
  SHARED_CHROMIUM_TERMINAL_SCHEDULING_SLACK_MS,
  SharedHeadlessChromiumClosedError,
} from "../playwright-launch.ts";

/**
 * The defect this pins: an MCP stdio server answers tool calls concurrently, so
 * two capture calls that both find the cache empty both launch Chromium. The
 * second assignment drops the first browser, whose process is never closed and
 * outlives the call inside a 2 vCPU / 4 GB microVM. Reproduced against the real
 * `mcp-browser.ts` server before this fix: 4 concurrent `screenshot_page` calls
 * produced 4 distinct Chromium instances (one temp profile directory each).
 */
function fakeBrowser(): Browser & { closed: boolean; connected: boolean } {
  const browser = {
    connected: true,
    closed: false,
    isConnected(): boolean {
      return browser.connected;
    },
    async close(): Promise<void> {
      browser.closed = true;
      browser.connected = false;
    },
  };
  return browser as unknown as Browser & { closed: boolean; connected: boolean };
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
}

describe("createSharedHeadlessChromium", () => {
  test("concurrent callers share one launch instead of one browser each", async () => {
    let launches = 0;
    const shared = createSharedHeadlessChromium(async () => {
      launches += 1;
      await Bun.sleep(5);
      return fakeBrowser();
    });

    const browsers = await Promise.all([shared.get(), shared.get(), shared.get(), shared.get()]);

    expect(launches).toBe(1);
    // Every caller got the SAME instance: an identical count with different
    // objects would still mean leaked processes.
    expect(new Set(browsers).size).toBe(1);
  });

  test("a live browser is reused across sequential calls", async () => {
    let launches = 0;
    const shared = createSharedHeadlessChromium(async () => {
      launches += 1;
      return fakeBrowser();
    });

    const first = await shared.get();
    const second = await shared.get();

    expect(launches).toBe(1);
    expect(second).toBe(first);
  });

  test("a crashed browser is replaced on the next call", async () => {
    let launches = 0;
    const shared = createSharedHeadlessChromium(async () => {
      launches += 1;
      return fakeBrowser();
    });

    const first = (await shared.get()) as ReturnType<typeof fakeBrowser>;
    first.connected = false;
    const second = await shared.get();

    expect(launches).toBe(2);
    expect(second).not.toBe(first);
  });

  test("a failed launch is not cached, so the next call retries", async () => {
    let launches = 0;
    const shared = createSharedHeadlessChromium(async () => {
      launches += 1;
      if (launches === 1) throw new Error("Chromium launch timed out");
      return fakeBrowser();
    });

    await expect(shared.get()).rejects.toThrow("Chromium launch timed out");
    const recovered = await shared.get();

    expect(launches).toBe(2);
    expect(recovered.isConnected()).toBe(true);
  });

  /**
   * The worker force-exits on its own timer, and this holder's default terminal
   * budget is deliberately larger than that window (a full cold launch plus its
   * close). Before the caller budget existed, the two numbers were related only
   * by arithmetic: shutdown allowed 120s while the holder allowed 126s, so a
   * shutdown landing on a maximum-duration launch was killed mid-close and
   * orphaned the very Chromium child this holder exists to reap. The budget makes
   * the caller's window authoritative, so the relationship cannot invert again.
   */
  test("a caller budget bounds terminal close below the holder's own deadline", async () => {
    const budgetMs = 150;
    const shared = createSharedHeadlessChromium(
      () => new Promise<Browser>(() => {}),
      undefined,
      PLAYWRIGHT_CLEANUP_DEADLINE_MS,
    );
    void shared.get().catch(() => undefined);
    await flushMicrotasks();

    const startedAt = Date.now();
    const outcome = await shared.close(budgetMs);
    const elapsed = Date.now() - startedAt;

    expect(outcome).toBe("timed_out");
    // Far below both the holder default and the process shutdown window; the
    // upper bound only has to exclude the unbounded wait, not pin runner jitter.
    expect(elapsed).toBeLessThan(SHARED_CHROMIUM_TERMINAL_CLOSE_DEADLINE_MS);
    expect(elapsed).toBeLessThan(budgetMs + CHROMIUM_LAUNCH_TIMEOUT_MS / 10);
  });

  /**
   * A budget smaller than one cleanup slice must still spend what is left on the
   * close itself. Letting a slow launch consume the whole window would leave a
   * live browser with nothing to close it.
   */
  test("a budget smaller than the cleanup slice still closes an owned browser", async () => {
    const browser = fakeBrowser();
    const shared = createSharedHeadlessChromium(async () => browser);
    await shared.get();

    await shared.close(1);

    expect(browser.closed).toBe(true);
  });

  test("close releases the cached browser and closing twice is safe", async () => {
    const shared = createSharedHeadlessChromium(async () => fakeBrowser());
    const browser = (await shared.get()) as ReturnType<typeof fakeBrowser>;

    await shared.close();
    await shared.close();

    expect(browser.closed).toBe(true);
  });

  test("invalidating a poisoned browser makes the next caller launch a replacement", async () => {
    const browsers: ReturnType<typeof fakeBrowser>[] = [];
    const shared = createSharedHeadlessChromium(async () => {
      const browser = fakeBrowser();
      browsers.push(browser);
      return browser;
    });

    const poisoned = await shared.get();
    await shared.invalidate(poisoned);
    const recovered = await shared.get();

    expect(browsers).toHaveLength(2);
    expect(recovered).not.toBe(poisoned);
    expect((poisoned as ReturnType<typeof fakeBrowser>).closed).toBe(true);
  });

  test("invalidating an old browser does not evict its newer replacement", async () => {
    const shared = createSharedHeadlessChromium(async () => fakeBrowser());
    const old = (await shared.get()) as ReturnType<typeof fakeBrowser>;
    old.connected = false;
    const replacement = await shared.get();

    await shared.invalidate(old);

    expect(await shared.get()).toBe(replacement);
  });

  test("terminal close adopts and closes a launch that is still in flight", async () => {
    let resolveLaunch!: (browser: Browser) => void;
    const launch = new Promise<Browser>((resolve) => {
      resolveLaunch = resolve;
    });
    const shared = createSharedHeadlessChromium(() => launch);
    const pendingGet = shared.get();
    const closing = shared.close();
    const browser = fakeBrowser();

    resolveLaunch(browser);

    await expect(pendingGet).rejects.toBeInstanceOf(SharedHeadlessChromiumClosedError);
    await expect(closing).resolves.toBe("completed");
    expect(browser.closed).toBe(true);
  });

  test("a get that races terminal close cannot receive a browser being killed", async () => {
    let resolveLaunch!: (browser: Browser) => void;
    const launch = new Promise<Browser>((resolve) => {
      resolveLaunch = resolve;
    });
    const shared = createSharedHeadlessChromium(() => launch);
    const firstGet = shared.get();
    const closing = shared.close();
    const racingGet = expect(Promise.resolve().then(() => shared.get())).rejects.toBeInstanceOf(
      SharedHeadlessChromiumClosedError,
    );
    resolveLaunch(fakeBrowser());

    await expect(firstGet).rejects.toBeInstanceOf(SharedHeadlessChromiumClosedError);
    await racingGet;
    await expect(closing).resolves.toBe("completed");
  });

  test("terminal close remains bounded when Playwright close never settles", async () => {
    const browser = fakeBrowser();
    browser.close = () => new Promise<void>(() => {});
    const shared = createSharedHeadlessChromium(async () => browser, undefined, 10);
    await shared.get();

    await expect(shared.close()).resolves.toBe("timed_out");
    await expect(shared.get()).rejects.toBeInstanceOf(SharedHeadlessChromiumClosedError);
  });

  test("terminal close spends one cleanup budget on a never-settling cached browser", async () => {
    jest.useFakeTimers();
    try {
      const browser = fakeBrowser();
      browser.close = () => new Promise<void>(() => {});
      const shared = createSharedHeadlessChromium(async () => browser, undefined, 10, 30);
      await shared.get();

      const closing = shared.close();
      let terminalSettled = false;
      void closing.then(() => {
        terminalSettled = true;
      });
      await flushMicrotasks();
      jest.advanceTimersByTime(9);
      await flushMicrotasks();
      expect(terminalSettled).toBe(false);

      jest.advanceTimersByTime(1);
      await flushMicrotasks();
      await expect(closing).resolves.toBe("timed_out");
    } finally {
      jest.useRealTimers();
    }
  });

  test("terminal close joins an invalidate already closing the browser", async () => {
    let releaseClose!: () => void;
    const browser = fakeBrowser();
    browser.close = () =>
      new Promise<void>((resolve) => {
        releaseClose = resolve;
      });
    const shared = createSharedHeadlessChromium(async () => browser, undefined, 100);
    await shared.get();

    const invalidating = shared.invalidate(browser);
    const closing = shared.close();
    let terminalSettled = false;
    void closing.then(() => {
      terminalSettled = true;
    });
    await Bun.sleep(10);

    expect(terminalSettled).toBe(false);
    releaseClose();
    await expect(invalidating).resolves.toBe("completed");
    await expect(closing).resolves.toBe("completed");
  });

  test("terminal close joins an invalidation registered while its first target is closing", async () => {
    let releaseOldClose!: () => void;
    let releaseReplacementClose!: () => void;
    let markReplacementCloseStarted!: () => void;
    const replacementCloseStarted = new Promise<void>((resolve) => {
      markReplacementCloseStarted = resolve;
    });
    const old = fakeBrowser();
    old.close = () =>
      new Promise<void>((resolve) => {
        releaseOldClose = resolve;
      });
    const replacement = fakeBrowser();
    replacement.close = () =>
      new Promise<void>((resolve) => {
        releaseReplacementClose = resolve;
        markReplacementCloseStarted();
      });
    let launches = 0;
    const shared = createSharedHeadlessChromium(async () => {
      launches += 1;
      return launches === 1 ? old : replacement;
    });
    await shared.get();
    old.connected = false;
    await shared.get();

    const closing = shared.close();
    await replacementCloseStarted;
    const invalidatingOld = shared.invalidate(old);
    releaseReplacementClose();
    await expect(
      Promise.race([closing.then(() => "settled" as const), Bun.sleep(20).then(() => "pending" as const)]),
    ).resolves.toBe("pending");

    releaseOldClose();
    await expect(invalidatingOld).resolves.toBe("completed");
    await expect(closing).resolves.toBe("completed");
  });

  test("terminal close owns superseded browsers before their callers invalidate them", async () => {
    const old = fakeBrowser();
    const replacement = fakeBrowser();
    let oldCloseCalls = 0;
    let replacementCloseCalls = 0;
    old.close = async () => {
      oldCloseCalls += 1;
      old.closed = true;
      old.connected = false;
    };
    replacement.close = async () => {
      replacementCloseCalls += 1;
      replacement.closed = true;
      replacement.connected = false;
    };
    let launches = 0;
    const shared = createSharedHeadlessChromium(async () => {
      launches += 1;
      return launches === 1 ? old : replacement;
    });
    await shared.get();
    old.connected = false;
    await shared.get();

    await expect(shared.close()).resolves.toBe("completed");
    expect(oldCloseCalls).toBe(1);
    expect(replacementCloseCalls).toBe(1);

    await expect(shared.invalidate(old)).resolves.toBe("completed");
    expect(oldCloseCalls).toBe(1);
  });

  test("terminal close reports a timed-out invalidate it joined", async () => {
    const browser = fakeBrowser();
    browser.close = () => new Promise<void>(() => {});
    const shared = createSharedHeadlessChromium(async () => browser, undefined, 10);
    await shared.get();

    const invalidating = shared.invalidate(browser);
    const closing = shared.close();

    await expect(invalidating).resolves.toBe("timed_out");
    await expect(closing).resolves.toBe("timed_out");
  });

  test("terminal close retains an invalidation after its caller deadline expires", async () => {
    jest.useFakeTimers();
    try {
      const browser = fakeBrowser();
      let closeCalls = 0;
      browser.close = () =>
        new Promise<void>((resolve) => {
          closeCalls += 1;
          setTimeout(() => {
            browser.closed = true;
            browser.connected = false;
            resolve();
          }, 150);
        });
      const shared = createSharedHeadlessChromium(async () => browser, undefined, 100);
      await shared.get();

      const invalidating = shared.invalidate(browser);
      await flushMicrotasks();
      jest.advanceTimersByTime(100);
      await flushMicrotasks();
      await expect(invalidating).resolves.toBe("timed_out");

      const closing = shared.close();
      let terminalSettled = false;
      void closing.then(() => {
        terminalSettled = true;
      });
      await flushMicrotasks();
      expect(terminalSettled).toBe(false);

      jest.advanceTimersByTime(49);
      await flushMicrotasks();
      expect(terminalSettled).toBe(false);
      expect(browser.closed).toBe(false);

      jest.advanceTimersByTime(1);
      await flushMicrotasks();
      await expect(closing).resolves.toBe("completed");
      expect(browser.closed).toBe(true);
      expect(closeCalls).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });

  test("terminal close reports retained invalidation debt that still cannot settle", async () => {
    jest.useFakeTimers();
    try {
      const browser = fakeBrowser();
      let closeCalls = 0;
      browser.close = () => {
        closeCalls += 1;
        return new Promise<void>(() => {});
      };
      const shared = createSharedHeadlessChromium(async () => browser, undefined, 10, 30);
      await shared.get();

      const invalidating = shared.invalidate(browser);
      await flushMicrotasks();
      jest.advanceTimersByTime(10);
      await flushMicrotasks();
      await expect(invalidating).resolves.toBe("timed_out");

      const closing = shared.close();
      let terminalSettled = false;
      void closing.then(() => {
        terminalSettled = true;
      });
      await flushMicrotasks();
      expect(terminalSettled).toBe(false);

      jest.advanceTimersByTime(9);
      await flushMicrotasks();
      expect(terminalSettled).toBe(false);

      jest.advanceTimersByTime(1);
      await flushMicrotasks();
      await expect(closing).resolves.toBe("timed_out");
      expect(closeCalls).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });

  test("terminal close reports a rejected invalidation instead of losing its cleanup debt", async () => {
    const browser = fakeBrowser();
    let closeCalls = 0;
    browser.close = async () => {
      closeCalls += 1;
      throw new Error("Playwright transport closed before Chromium exited");
    };
    const shared = createSharedHeadlessChromium(async () => browser, undefined, 10);
    await shared.get();

    await expect(shared.invalidate(browser)).resolves.toBe("failed");
    await expect(shared.close()).resolves.toBe("failed");
    expect(closeCalls).toBe(1);
  });

  test("terminal close has one wall-clock even with invalidate, replacement launch, and close", async () => {
    const poisoned = fakeBrowser();
    poisoned.close = () => new Promise<void>(() => {});
    const replacement = fakeBrowser();
    let launches = 0;
    // The claim is that close spends one wall-clock rather than stacking the
    // invalidate budget, the launch wait, and its own budget. Distinguishing
    // those two outcomes has to survive scheduler jitter on a loaded CI runner,
    // so the same ratios run on a 10x scale: one wall-clock lands near 300-400ms
    // while any stacked variant needs the full 600ms launch deadline or more.
    const shared = createSharedHeadlessChromium(
      async () => {
        launches += 1;
        if (launches === 1) return poisoned;
        await Bun.sleep(300);
        return replacement;
      },
      undefined,
      100,
      600,
    );
    await shared.get();
    void shared.invalidate(poisoned);
    const replacementLaunch = shared.get();
    const replacementOutcome = replacementLaunch.then(
      () => null,
      (error: unknown) => error,
    );
    const startedAt = Date.now();

    await expect(shared.close()).resolves.toBe("timed_out");
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(250);
    expect(Date.now() - startedAt).toBeLessThan(600);
    expect(await replacementOutcome).toBeInstanceOf(SharedHeadlessChromiumClosedError);
    expect(replacement.closed).toBe(true);
  });

  test("terminal close waits for an authorized cold launch before exiting", async () => {
    const browser = fakeBrowser();
    const shared = createSharedHeadlessChromium(
      async () => {
        await Bun.sleep(30);
        return browser;
      },
      undefined,
      10,
      60,
    );
    const launch = shared.get();
    const launchOutcome = launch.then(
      () => null,
      (error: unknown) => error,
    );
    const startedAt = Date.now();

    await expect(shared.close()).resolves.toBe("completed");
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(25);
    expect(await launchOutcome).toBeInstanceOf(SharedHeadlessChromiumClosedError);
    expect(browser.closed).toBe(true);
  });

  test("terminal close reserves the full cleanup budget after a maximum-duration cold launch", async () => {
    jest.useFakeTimers();
    try {
      const startedAt = Date.now();
      const browser = fakeBrowser();
      const timing: { closeStartedAt: number | null } = { closeStartedAt: null };
      browser.close = () =>
        new Promise<void>((resolve) => {
          timing.closeStartedAt = Date.now();
          setTimeout(() => {
            browser.closed = true;
            browser.connected = false;
            resolve();
          }, PLAYWRIGHT_CLEANUP_DEADLINE_MS);
        });
      const shared = createSharedHeadlessChromium(
        () =>
          new Promise<Browser>((resolve) => {
            setTimeout(() => resolve(browser), CHROMIUM_LAUNCH_TIMEOUT_MS);
          }),
        undefined,
        PLAYWRIGHT_CLEANUP_DEADLINE_MS + SHARED_CHROMIUM_TERMINAL_SCHEDULING_SLACK_MS,
      );
      const pendingGet = shared.get();
      const closing = shared.close();
      let terminalSettled = false;
      void closing.then(() => {
        terminalSettled = true;
      });

      jest.advanceTimersByTime(CHROMIUM_LAUNCH_TIMEOUT_MS);
      await flushMicrotasks();
      expect(timing.closeStartedAt).toBe(startedAt + CHROMIUM_LAUNCH_TIMEOUT_MS);
      expect(terminalSettled).toBe(false);

      jest.advanceTimersByTime(PLAYWRIGHT_CLEANUP_DEADLINE_MS - 1);
      await flushMicrotasks();
      expect(browser.closed).toBe(false);
      expect(terminalSettled).toBe(false);

      jest.advanceTimersByTime(1);
      await flushMicrotasks();
      await expect(pendingGet).rejects.toBeInstanceOf(SharedHeadlessChromiumClosedError);
      await expect(closing).resolves.toBe("completed");
      expect(browser.closed).toBe(true);
      expect(SHARED_CHROMIUM_TERMINAL_CLOSE_DEADLINE_MS).toBe(
        CHROMIUM_LAUNCH_TIMEOUT_MS + PLAYWRIGHT_CLEANUP_DEADLINE_MS + SHARED_CHROMIUM_TERMINAL_SCHEDULING_SLACK_MS,
      );
    } finally {
      jest.useRealTimers();
    }
  });
});
