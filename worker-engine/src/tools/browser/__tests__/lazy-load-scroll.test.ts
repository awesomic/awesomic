import { describe, expect, test } from "bun:test";
import {
  LAZY_LOAD_SCROLL_BUDGET_MS,
  LAZY_LOAD_SCROLL_HOST_GRACE_MS,
  LAZY_LOAD_SCROLL_STEP_DELAY_MS,
  LAZY_LOAD_SCROLL_STEP_PX,
  lazyLoadScrollHostDeadlineMs,
  lazyLoadScrollMaxSteps,
  lazyLoadScrollPlan,
  runLazyLoadScrollWithDeadline,
  scrollPageForLazyLoad,
} from "../lazy-load-scroll.ts";
import { PageRealmDeadlineError } from "../page-realm-deadline.ts";

describe("lazy-load scroll budget", () => {
  test("the default plan carries the documented step, delay, and derived cap", () => {
    expect(lazyLoadScrollPlan()).toEqual({
      stepPx: LAZY_LOAD_SCROLL_STEP_PX,
      stepDelayMs: LAZY_LOAD_SCROLL_STEP_DELAY_MS,
      maxSteps: LAZY_LOAD_SCROLL_BUDGET_MS / LAZY_LOAD_SCROLL_STEP_DELAY_MS,
      budgetMs: LAZY_LOAD_SCROLL_BUDGET_MS,
    });
  });

  test("a degenerate budget still permits one step instead of skipping the pass", () => {
    expect(lazyLoadScrollMaxSteps(0, LAZY_LOAD_SCROLL_STEP_DELAY_MS)).toBe(1);
    expect(lazyLoadScrollMaxSteps(LAZY_LOAD_SCROLL_BUDGET_MS, 0)).toBe(1);
    expect(lazyLoadScrollMaxSteps(Number.NaN, LAZY_LOAD_SCROLL_STEP_DELAY_MS)).toBe(1);
  });
});

/**
 * The real in-page pass, run against a stand-in page. A page with slow frames
 * keeps yielding, but every step costs a frame rather than `stepDelayMs`; the
 * step cap alone then let the pass run far past its budget into the host
 * deadline, which killed a page that was still answering.
 */
describe("lazy-load scroll pass in the page", () => {
  async function runOnStandInPage(
    plan: Parameters<typeof scrollPageForLazyLoad>[0],
    page: { scrollHeight: (scrollsSoFar: number) => number; frameCostMs: number },
  ): Promise<{ scrolls: number[]; elapsedMs: number }> {
    const scrolls: number[] = [];
    const globals = globalThis as unknown as Record<string, unknown>;
    const saved = { window: globals.window, document: globals.document };
    globals.document = {
      body: {
        get scrollHeight() {
          return page.scrollHeight(scrolls.length);
        },
      },
    };
    globals.window = {
      scrollTo: (_x: number, y: number) => {
        scrolls.push(y);
        // A slow frame: the main thread is busy before the awaited delay can run.
        const until = performance.now() + page.frameCostMs;
        while (performance.now() < until) {}
      },
    };
    const startedAt = performance.now();
    try {
      await scrollPageForLazyLoad(plan);
    } finally {
      globals.window = saved.window;
      globals.document = saved.document;
    }
    return { scrolls, elapsedMs: performance.now() - startedAt };
  }

  test("a page with slow frames stops at the wall-clock budget, not after every step", async () => {
    // 40 steps of 5ms fit the 200ms budget on paper; each step really costs ~35ms.
    const plan = lazyLoadScrollPlan(200, 5, 400);
    const { scrolls, elapsedMs } = await runOnStandInPage(plan, { scrollHeight: () => 1_000_000, frameCostMs: 30 });
    expect(plan.maxSteps).toBe(40);
    expect(scrolls.length - 1).toBeLessThan(plan.maxSteps / 2);
    expect(elapsedMs).toBeLessThan(400);
    expect(scrolls.at(-1)).toBe(0);
  });

  test("a fast page still walks its full height and returns to the top", async () => {
    const plan = lazyLoadScrollPlan(5_000, 1, 400);
    const { scrolls } = await runOnStandInPage(plan, { scrollHeight: () => 2_000, frameCostMs: 0 });
    expect(scrolls).toEqual([0, 400, 800, 1_200, 1_600, 0]);
  });

  test("a page that grows faster than the cursor stops at the step cap", async () => {
    // Reveal-on-scroll growth: every step adds more height than the step advances.
    const plan = { ...lazyLoadScrollPlan(), stepDelayMs: 1, maxSteps: 10 };
    const { scrolls } = await runOnStandInPage(plan, {
      scrollHeight: (scrollsSoFar) => 4_000 + scrollsSoFar * 800,
      frameCostMs: 0,
    });
    expect(scrolls.length - 1).toBe(plan.maxSteps);
    expect(scrolls.at(-1)).toBe(0);
  });

  test("a degenerate budget still takes one step instead of skipping the pass", async () => {
    const plan = { ...lazyLoadScrollPlan(), budgetMs: 0 };
    const { scrolls } = await runOnStandInPage(plan, { scrollHeight: () => 10_000, frameCostMs: 0 });
    expect(scrolls).toEqual([0, 0]);
  });
});

/**
 * The step cap only binds a page that keeps yielding back to the loop. These
 * cover the pages that do not: a scroll handler that blocks the main thread, or
 * a replaced `setTimeout` whose delay never resolves. In both cases
 * `page.evaluate` never settles and carries no Playwright timeout, so the host
 * deadline is the only thing left holding the boundary.
 */
describe("lazy-load scroll host deadline", () => {
  test("terminates the page and throws when the evaluation never settles", async () => {
    // A page that blocked synchronously or replaced its timers: the promise
    // returned by `page.evaluate` simply never resolves.
    const wedged = new Promise<never>(() => {});
    let terminated = 0;

    const started = Date.now();
    await expect(
      runLazyLoadScrollWithDeadline(
        () => wedged,
        async () => {
          terminated += 1;
        },
        25,
      ),
    ).rejects.toBeInstanceOf(PageRealmDeadlineError);

    expect(terminated).toBe(1);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("names the deadline it exceeded so a tool error is diagnosable", async () => {
    const attempt = runLazyLoadScrollWithDeadline(
      () => new Promise<never>(() => {}),
      async () => undefined,
      25,
    );
    await expect(attempt).rejects.toThrow(/25ms host deadline/);
    await expect(attempt).rejects.toThrow(/never yielded back/);
  });

  test("a pass that finishes inside the deadline is left alone", async () => {
    let terminated = 0;
    await runLazyLoadScrollWithDeadline(
      async () => "done",
      async () => {
        terminated += 1;
      },
      5_000,
    );
    expect(terminated).toBe(0);
  });

  test("a failing evaluation surfaces its own error rather than a deadline", async () => {
    let terminated = 0;
    await expect(
      runLazyLoadScrollWithDeadline(
        async () => {
          throw new Error("navigation destroyed the page");
        },
        async () => {
          terminated += 1;
        },
        5_000,
      ),
    ).rejects.toThrow("navigation destroyed the page");
    expect(terminated).toBe(0);
  });

  test("a termination that itself fails still reports the deadline", async () => {
    await expect(
      runLazyLoadScrollWithDeadline(
        () => new Promise<never>(() => {}),
        async () => {
          throw new Error("target already closed");
        },
        25,
      ),
    ).rejects.toBeInstanceOf(PageRealmDeadlineError);
  });

  test("the host deadline sits above the in-page budget it backstops", () => {
    expect(lazyLoadScrollHostDeadlineMs()).toBe(LAZY_LOAD_SCROLL_BUDGET_MS + LAZY_LOAD_SCROLL_HOST_GRACE_MS);
    expect(lazyLoadScrollHostDeadlineMs()).toBeGreaterThan(
      lazyLoadScrollPlan().maxSteps * LAZY_LOAD_SCROLL_STEP_DELAY_MS,
    );
    // A degenerate budget must not collapse the ceiling to zero.
    expect(lazyLoadScrollHostDeadlineMs(0, 0)).toBe(LAZY_LOAD_SCROLL_BUDGET_MS + LAZY_LOAD_SCROLL_HOST_GRACE_MS);
    expect(lazyLoadScrollHostDeadlineMs(Number.NaN, Number.NaN)).toBeGreaterThan(0);
  });
});
