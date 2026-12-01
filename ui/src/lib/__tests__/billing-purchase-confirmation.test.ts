import { afterEach, describe, expect, jest, test } from "bun:test";
import type { BillingStatus } from "../../api/billing";
import {
  isPurchaseReflected,
  type PaidPurchase,
  PURCHASE_CONFIRM_DELAYS_MS,
  waitForPurchase,
} from "../billing-purchase-confirmation";

function status(plan: string, creditBalance: number): BillingStatus {
  return {
    plan,
    planName: plan,
    status: plan === "none" ? "none" : "active",
    usage: 0,
    limit: 199,
    creditBalance,
    periodStart: null,
    periodEnd: null,
    cancelAtPeriodEnd: false,
    entitled: plan !== "none",
    blockReason: null,
  };
}

function paid(overrides: Partial<PaidPurchase>): PaidPurchase {
  return { names: ["Pro"], aiPlanId: null, credits: null, ...overrides };
}

describe("isPurchaseReflected", () => {
  test("an AI plan shows once the status names the plan bought", () => {
    expect(isPurchaseReflected(paid({ aiPlanId: "pro" }), status("none", 0))).toBe(false);
    expect(isPurchaseReflected(paid({ aiPlanId: "pro" }), status("pro", 0))).toBe(true);
  });

  test("a teammate's funded team does not prove their own new plan", () => {
    expect(isPurchaseReflected(paid({ aiPlanId: "pro" }), status("team", 0))).toBe(false);
  });

  test("credits show only once the balance is above the starting one", () => {
    const purchase = paid({ credits: { before: 10 } });
    expect(isPurchaseReflected(purchase, status("pro", 10))).toBe(false);
    expect(isPurchaseReflected(purchase, status("pro", 9))).toBe(false);
    expect(isPurchaseReflected(purchase, status("pro", 35))).toBe(true);
  });

  test("credits with no starting balance are never proven", () => {
    expect(isPurchaseReflected(paid({ credits: { before: null } }), status("pro", 500))).toBe(false);
  });

  test("an AI plan and credits bought together wait for both", () => {
    const purchase = paid({ aiPlanId: "pro", credits: { before: 0 } });
    expect(isPurchaseReflected(purchase, status("pro", 0))).toBe(false);
    expect(isPurchaseReflected(purchase, status("none", 50))).toBe(false);
    expect(isPurchaseReflected(purchase, status("pro", 50))).toBe(true);
  });

  test("a talent plan alone was proven by the billing owner's answer", () => {
    expect(isPurchaseReflected(paid({ names: ["Graphic Pack"] }), status("none", 0))).toBe(true);
  });
});

describe("waitForPurchase", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  /** Let the loop reach its next pause, then skip that pause. */
  async function step(ms: number): Promise<void> {
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    jest.advanceTimersByTime(ms);
  }

  test("the budget is a short backoff of about twenty seconds", () => {
    expect([...PURCHASE_CONFIRM_DELAYS_MS]).toEqual([1000, 2000, 3000, 5000, 8000]);
  });

  test("stops at the first read that shows the purchase", async () => {
    const reads = [false, false, true, true];
    const read = jest.fn(async () => reads.shift() ?? false);
    const signal = new AbortController().signal;

    const result = await waitForPurchase({ read, isReflected: (v) => v, delays: [0, 0, 0, 0, 0], signal });

    expect(result).toBe(true);
    expect(read).toHaveBeenCalledTimes(3);
  });

  test("an already reflected first read needs no wait", async () => {
    jest.useFakeTimers();
    const read = jest.fn(async () => true);
    const result = await waitForPurchase({
      read,
      isReflected: (v) => v,
      delays: PURCHASE_CONFIRM_DELAYS_MS,
      signal: new AbortController().signal,
    });
    expect(result).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
  });

  test("gives up after one read per delay plus the first, waiting each delay in turn", async () => {
    jest.useFakeTimers();
    const read = jest.fn(async () => false);
    const done = waitForPurchase({
      read,
      isReflected: (v) => v,
      delays: PURCHASE_CONFIRM_DELAYS_MS,
      signal: new AbortController().signal,
    });

    for (const [i, delay] of PURCHASE_CONFIRM_DELAYS_MS.entries()) {
      await step(delay - 1);
      // One millisecond short of the delay, the next read has not started.
      expect(read).toHaveBeenCalledTimes(i + 1);
      jest.advanceTimersByTime(1);
    }

    expect(await done).toBe(false);
    expect(read).toHaveBeenCalledTimes(PURCHASE_CONFIRM_DELAYS_MS.length + 1);
  });

  test("a failed read waits for the next one instead of ending the wait", async () => {
    const reads: Array<boolean | null> = [null, true];
    const read = jest.fn(async () => reads.shift() ?? null);
    const result = await waitForPurchase({
      read,
      isReflected: (v) => v,
      delays: [0, 0],
      signal: new AbortController().signal,
    });
    expect(result).toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
  });

  test("abort stops the wait at once and reads nothing more", async () => {
    jest.useFakeTimers();
    const controller = new AbortController();
    const read = jest.fn(async () => false);
    const done = waitForPurchase({
      read,
      isReflected: (v) => v,
      delays: PURCHASE_CONFIRM_DELAYS_MS,
      signal: controller.signal,
    });
    await step(0);
    controller.abort();

    expect(await done).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
  });

  test("a read that lands after abort does not count as confirmed", async () => {
    const controller = new AbortController();
    const read = jest.fn(async () => {
      controller.abort();
      return true;
    });
    const result = await waitForPurchase({ read, isReflected: (v) => v, delays: [], signal: controller.signal });
    expect(result).toBe(false);
  });
});
