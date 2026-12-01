import { runPageRealmCallWithDeadline } from "./page-realm-deadline.ts";

/**
 * Bounded lazy-load scroll pass for `screenshot_page`.
 *
 * WHY: the capture step scrolls the page so `loading="lazy"` images below the
 * fold resolve before the screenshot. That pass ran as
 * `for (let y = 0; y < document.body.scrollHeight; y += 400)`, re-reading
 * `document.body.scrollHeight` on every iteration. A landing page that grows
 * while it is scrolled — reveal-on-scroll sections, lazy images without an
 * intrinsic size — keeps pushing the bound ahead of the cursor, so the loop
 * never terminates. `page.evaluate` carries no Playwright timeout, so the whole
 * MCP call then hangs with no deadline instead of returning a screenshot or a
 * mapped error, which the provider can only observe as a tool-call timeout.
 *
 * The plan below turns that open-ended walk into a wall-clock budget the
 * capture path can never exceed while leaving normal pages untouched: a page
 * short enough to finish inside the budget still walks its full height.
 *
 * The step cap alone is not that budget. It assumes every step costs
 * `stepDelayMs`, but a step costs whatever the page's main thread makes it
 * cost: on a page whose frames are slow (a heavy WebGL or canvas scene, which
 * the GPU-less capture Chromium renders in software) each awaited delay
 * resolves only after the frame in front of it. Such a page keeps yielding, yet
 * 200 slow steps overran the 20s budget into the host deadline, which then
 * killed a page that was answering and discarded the whole capture. So the pass
 * also reads the clock and stops when the budget is spent.
 */

/** Pixels advanced per scroll step. */
export const LAZY_LOAD_SCROLL_STEP_PX = 400;

/** Settle time after each step so lazily requested bytes can start loading. */
export const LAZY_LOAD_SCROLL_STEP_DELAY_MS = 100;

/**
 * Wall-clock ceiling for the whole pass. Chosen against the bounded neighbours
 * on the same path (`page.goto` 15s, Playwright's 30s default for
 * `waitForLoadState`/`screenshot`) so the scroll pass can never be the longest
 * unattributed wait in a capture.
 */
export const LAZY_LOAD_SCROLL_BUDGET_MS = 20_000;

export type LazyLoadScrollPlan = {
  stepPx: number;
  stepDelayMs: number;
  maxSteps: number;
  budgetMs: number;
};

/**
 * Steps that fit in `budgetMs` at `stepDelayMs` each. Always at least one step,
 * so a capture never skips the pass entirely because of a small budget.
 */
export function lazyLoadScrollMaxSteps(budgetMs: number, stepDelayMs: number): number {
  if (!Number.isFinite(budgetMs) || !Number.isFinite(stepDelayMs) || stepDelayMs <= 0) return 1;
  return Math.max(1, Math.floor(budgetMs / stepDelayMs));
}

/** The bounded plan handed to the in-page scroll pass. */
export function lazyLoadScrollPlan(
  budgetMs: number = LAZY_LOAD_SCROLL_BUDGET_MS,
  stepDelayMs: number = LAZY_LOAD_SCROLL_STEP_DELAY_MS,
  stepPx: number = LAZY_LOAD_SCROLL_STEP_PX,
): LazyLoadScrollPlan {
  return { stepPx, stepDelayMs, maxSteps: lazyLoadScrollMaxSteps(budgetMs, stepDelayMs), budgetMs };
}

/**
 * The in-page scroll pass, handed to `page.evaluate`. Playwright serializes it,
 * so it must stay self-contained: no imports, no closure over module values.
 * It stops at the first of: the bottom of the page, `maxSteps`, or `budgetMs`
 * of wall clock — always after at least one step, like `lazyLoadScrollMaxSteps`.
 */
export async function scrollPageForLazyLoad({
  stepPx,
  stepDelayMs,
  maxSteps,
  budgetMs,
}: LazyLoadScrollPlan): Promise<void> {
  const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const startedAt = performance.now();
  let y = 0;
  for (
    let step = 0;
    step < maxSteps && y < document.body.scrollHeight && (step === 0 || performance.now() - startedAt < budgetMs);
    step += 1
  ) {
    window.scrollTo(0, y);
    await delay(stepDelayMs);
    y += stepPx;
  }
  window.scrollTo(0, 0);
}

/**
 * Grace added on top of the in-page budget before the host gives up.
 *
 * WHY a host-side deadline exists at all: `maxSteps` bounds how many iterations
 * the in-page loop *intends* to run, but the loop is artifact-controlled
 * JavaScript. A page can block the main thread synchronously inside a scroll
 * handler, or replace `setTimeout` so the awaited delay never resolves — and
 * `page.evaluate` carries no Playwright timeout, so the evaluation simply never
 * settles. The step cap cannot bind a page that never yields back to it.
 *
 * The ceiling itself is enforced by `runPageRealmCallWithDeadline`, which owns
 * that mechanism for every page-realm call on the capture path. The grace is
 * deliberately larger than one step so a page that merely finishes its last
 * delay late is not killed for it.
 */
export const LAZY_LOAD_SCROLL_HOST_GRACE_MS = 5_000;

/** Name this pass reports when it outlives its deadline. */
export const LAZY_LOAD_SCROLL_OPERATION = "lazy-load scroll pass";

/** Wall-clock ceiling enforced outside the page realm. */
export function lazyLoadScrollHostDeadlineMs(
  budgetMs: number = LAZY_LOAD_SCROLL_BUDGET_MS,
  graceMs: number = LAZY_LOAD_SCROLL_HOST_GRACE_MS,
): number {
  const budget = Number.isFinite(budgetMs) && budgetMs > 0 ? budgetMs : LAZY_LOAD_SCROLL_BUDGET_MS;
  const grace = Number.isFinite(graceMs) && graceMs > 0 ? graceMs : LAZY_LOAD_SCROLL_HOST_GRACE_MS;
  return budget + grace;
}

/** Runs the in-page scroll pass under a deadline the page cannot influence. */
export async function runLazyLoadScrollWithDeadline(
  run: () => Promise<unknown>,
  terminate: () => Promise<unknown>,
  deadlineMs: number = lazyLoadScrollHostDeadlineMs(),
): Promise<void> {
  await runPageRealmCallWithDeadline({
    operation: LAZY_LOAD_SCROLL_OPERATION,
    run,
    terminate,
    deadlineMs,
  });
}
