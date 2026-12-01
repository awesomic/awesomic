/**
 * Tests for the billing store's post-Checkout confirmation. The HTTP layer is
 * stubbed via `mock.module`, keeping the rest of the module's surface real.
 */

import { afterEach, beforeEach, describe, expect, it, jest, mock } from "bun:test";
import type { BillingStatus } from "../../api/billing";

function status(plan: string, creditBalance = 0): BillingStatus {
  return {
    plan,
    planName: plan,
    status: "active",
    usage: 0,
    limit: 199,
    creditBalance,
    periodStart: null,
    periodEnd: null,
    cancelAtPeriodEnd: false,
    entitled: true,
    blockReason: null,
  };
}

const refreshBillingStatus = mock(async () => status("pro"));
const getBillingStatus = mock(async () => status("none"));
const createPortal = mock(async () => ({ url: "https://portal.test" }));

const realBillingApi = await import("../../api/billing");
mock.module("../../api/billing", () => ({
  ...realBillingApi,
  refreshBillingStatus,
  getBillingStatus,
  createPortal,
}));

const { useBillingStore } = await import("../billing-store");

/** An AI plan the billing owner charged; credits bought on top of a $10 balance. */
const PLAN = { names: ["Pro agent plan"], aiPlanId: "pro", credits: null };
const CREDITS_FROM_10 = { names: ["$25 in credits"], aiPlanId: null, credits: { before: 10 } };

/** Let pending reads settle, then skip the backoff pause in between. */
async function advance(ms: number): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
  jest.advanceTimersByTime(ms);
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

beforeEach(() => {
  useBillingStore.setState({ status: null, isLoading: false, error: null });
  for (const fn of [refreshBillingStatus, getBillingStatus]) fn.mockClear();
});

afterEach(() => {
  jest.useRealTimers();
});

describe("billing-store confirmPurchase", () => {
  it("confirms on the first read when the billing owner already has the plan", async () => {
    const confirmed = await useBillingStore.getState().confirmPurchase(PLAN, new AbortController().signal);

    expect(confirmed).toBe(true);
    expect(refreshBillingStatus).toHaveBeenCalledTimes(1);
    expect(getBillingStatus).not.toHaveBeenCalled();
    expect(useBillingStore.getState().status?.plan).toBe("pro");
    expect(useBillingStore.getState().isLoading).toBe(false);
  });

  it("keeps re-reading while the webhook lags, showing each answer, and stops once the plan lands", async () => {
    jest.useFakeTimers();
    refreshBillingStatus
      .mockImplementationOnce(async () => status("none"))
      .mockImplementationOnce(async () => status("none"))
      .mockImplementationOnce(async () => status("pro"));

    const done = useBillingStore.getState().confirmPurchase(PLAN, new AbortController().signal);
    await advance(0);
    expect(useBillingStore.getState().status?.plan).toBe("none");
    expect(useBillingStore.getState().isLoading).toBe(false);
    await advance(1000);
    await advance(2000);

    expect(await done).toBe(true);
    expect(refreshBillingStatus).toHaveBeenCalledTimes(3);
    expect(useBillingStore.getState().status?.plan).toBe("pro");
  });

  it("falls back to the local status instead of an error when one sync fails", async () => {
    refreshBillingStatus.mockImplementationOnce(async () => {
      throw new Error("Billing is not configured for this environment.");
    });
    getBillingStatus.mockImplementationOnce(async () => status("pro"));

    const confirmed = await useBillingStore.getState().confirmPurchase(PLAN, new AbortController().signal);

    expect(confirmed).toBe(true);
    expect(getBillingStatus).toHaveBeenCalledTimes(1);
    expect(useBillingStore.getState().error).toBeNull();
  });

  it("confirms credits only once the balance rises above the starting one", async () => {
    jest.useFakeTimers();
    refreshBillingStatus
      .mockImplementationOnce(async () => status("pro", 10))
      .mockImplementationOnce(async () => status("pro", 35));

    const done = useBillingStore.getState().confirmPurchase(CREDITS_FROM_10, new AbortController().signal);
    await advance(0);
    await advance(1000);

    expect(await done).toBe(true);
    expect(useBillingStore.getState().status?.creditBalance).toBe(35);
  });

  it("a read that lands after abort changes nothing", async () => {
    const controller = new AbortController();
    refreshBillingStatus.mockImplementationOnce(async () => {
      controller.abort();
      return status("pro");
    });

    const confirmed = await useBillingStore.getState().confirmPurchase(PLAN, controller.signal);

    expect(confirmed).toBe(false);
    expect(useBillingStore.getState().status).toBeNull();
  });
});

describe("billing-store openPortal", () => {
  it("ignores a second click while the portal request is still out, and allows one after it fails", async () => {
    let finish: (value: { url: string }) => void = () => {};
    createPortal.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    createPortal.mockImplementationOnce(async () => {
      throw new Error("Portal refused");
    });
    const location = { href: "" };
    const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "window", { value: { location }, configurable: true });
    try {
      const first = useBillingStore.getState().openPortal();
      await useBillingStore.getState().openPortal();
      expect(createPortal).toHaveBeenCalledTimes(1);
      finish({ url: "https://portal.test/first" });
      await first;
      expect(location.href).toBe("https://portal.test/first");

      await useBillingStore.getState().openPortal();
      expect(useBillingStore.getState().error).toBe("Portal refused");
      await useBillingStore.getState().openPortal();
      expect(createPortal).toHaveBeenCalledTimes(3);
    } finally {
      if (previous) Object.defineProperty(globalThis, "window", previous);
      else delete (globalThis as { window?: unknown }).window;
    }
  });
});
