import { describe, expect, test } from "bun:test";
import { installFakeTimers } from "../../test-utils/fake-timers";
import {
  API_NETWORK_BACKOFF_CAP_MS,
  API_NETWORK_BACKOFF_JITTER_RATIO,
  apiNetworkBackoffDelayMs,
  createApiNetworkBackoff,
  createApiPathBackoff,
} from "../api-network-backoff";

describe("API network backoff", () => {
  test("grows exponentially, bounds jitter, and caps the final delay", () => {
    expect(apiNetworkBackoffDelayMs(1, 0.5)).toBe(300);
    expect(apiNetworkBackoffDelayMs(2, 0.5)).toBe(900);
    expect(apiNetworkBackoffDelayMs(3, 0.5)).toBe(2_700);
    expect(apiNetworkBackoffDelayMs(1, 0)).toBe(300 * (1 - API_NETWORK_BACKOFF_JITTER_RATIO));
    expect(apiNetworkBackoffDelayMs(1, 1)).toBe(300 * (1 + API_NETWORK_BACKOFF_JITTER_RATIO));
    expect(apiNetworkBackoffDelayMs(20, 1)).toBe(API_NETWORK_BACKOFF_CAP_MS);
  });

  test("coalesces concurrent failures and admits one recovery probe", async () => {
    const timers = installFakeTimers();
    const backoff = createApiNetworkBackoff({ random: () => 0.5 });
    try {
      const first = await backoff.acquire();
      const concurrent = await backoff.acquire();
      backoff.reportFailure(first);
      backoff.reportFailure(concurrent);

      expect(backoff.getSnapshot()).toEqual({ degraded: true, failureRound: 1, retryDelayMs: 300 });

      let firstProbeReady = false;
      let secondProbeReady = false;
      const firstProbe = backoff.acquire().then((permit) => {
        firstProbeReady = true;
        return permit;
      });
      const secondProbe = backoff.acquire().then((permit) => {
        secondProbeReady = true;
        return permit;
      });

      timers.advanceBy(300);
      await Bun.sleep(0);
      expect(firstProbeReady).toBe(true);
      expect(secondProbeReady).toBe(false);

      backoff.reportSuccess(await firstProbe);
      expect((await secondProbe).probe).toBe(false);
      expect(backoff.getSnapshot()).toEqual({ degraded: false, failureRound: 0, retryDelayMs: null });
    } finally {
      backoff.reset();
      timers.restore();
    }
  });

  test("advances after a failed probe and resets the next outage after success", async () => {
    const timers = installFakeTimers();
    const backoff = createApiNetworkBackoff({ random: () => 0.5 });
    try {
      const initial = await backoff.acquire();
      backoff.reportFailure(initial);
      timers.advanceBy(300);
      await Bun.sleep(0);

      const probe = await backoff.acquire();
      expect(probe.probe).toBe(true);
      backoff.reportFailure(probe);
      expect(backoff.getSnapshot().retryDelayMs).toBe(900);

      timers.advanceBy(900);
      await Bun.sleep(0);
      const recovery = await backoff.acquire();
      backoff.reportSuccess(recovery);

      const nextOutage = await backoff.acquire();
      backoff.reportFailure(nextOutage);
      expect(backoff.getSnapshot()).toEqual({ degraded: true, failureRound: 1, retryDelayMs: 300 });
    } finally {
      backoff.reset();
      timers.restore();
    }
  });

  test("caller abort rejects a queued read without consuming the probe", async () => {
    const timers = installFakeTimers();
    const backoff = createApiNetworkBackoff({ random: () => 0.5 });
    try {
      const initial = await backoff.acquire();
      backoff.reportFailure(initial);
      const controller = new AbortController();
      const queued = backoff.acquire(controller.signal);
      controller.abort();
      await expect(queued).rejects.toMatchObject({ name: "AbortError" });

      timers.advanceBy(300);
      await Bun.sleep(0);
      expect((await backoff.acquire()).probe).toBe(true);
    } finally {
      backoff.reset();
      timers.restore();
    }
  });

  test("releasing an aborted active probe lets the next waiter continue", async () => {
    const timers = installFakeTimers();
    const backoff = createApiNetworkBackoff({ random: () => 0.5 });
    try {
      const initial = await backoff.acquire();
      backoff.reportFailure(initial);
      timers.advanceBy(300);
      await Bun.sleep(0);

      const abandonedProbe = await backoff.acquire();
      const nextProbe = backoff.acquire();
      backoff.release(abandonedProbe);
      expect((await nextProbe).probe).toBe(true);
    } finally {
      backoff.reset();
      timers.restore();
    }
  });

  test("does not let an unrelated healthy response hide a concurrent failure", async () => {
    const timers = installFakeTimers();
    const backoff = createApiNetworkBackoff({ random: () => 0.5 });
    try {
      const successful = await backoff.acquire();
      const failing = await backoff.acquire();
      backoff.reportSuccess(successful);
      backoff.reportFailure(failing);

      expect(backoff.getSnapshot()).toEqual({ degraded: true, failureRound: 1, retryDelayMs: 300 });
    } finally {
      backoff.reset();
      timers.restore();
    }
  });

  test("ignores an older failure after a degraded request recovers", async () => {
    const timers = installFakeTimers();
    const backoff = createApiNetworkBackoff({ random: () => 0.5 });
    try {
      const failing = await backoff.acquire();
      const recovery = await backoff.acquire();
      const stale = await backoff.acquire();
      backoff.reportFailure(failing);
      backoff.reportSuccess(recovery);
      backoff.reportFailure(stale);

      expect(backoff.getSnapshot()).toEqual({ degraded: false, failureRound: 0, retryDelayMs: null });
      expect(timers.nextDelay()).toBeNull();
    } finally {
      backoff.reset();
      timers.restore();
    }
  });
});

describe("API path backoff", () => {
  test("holds only the failing path and grows its window on repeated failures", async () => {
    const timers = installFakeTimers();
    const backoff = createApiPathBackoff({ random: () => 0.5 });
    try {
      backoff.reportFailure("/teams/me/plans");
      backoff.reportFailure("/teams/me/plans");
      expect(timers.nextDelay()).toBe(300);

      await backoff.wait("/agent/tasks/x/session");
      let released = false;
      const held = backoff.wait("/teams/me/plans").then(() => {
        released = true;
      });
      await Bun.sleep(0);
      expect(released).toBe(false);
      timers.advanceBy(300);
      await held;

      backoff.reportFailure("/teams/me/plans");
      expect(timers.nextDelay()).toBe(900);
    } finally {
      backoff.reset();
      timers.restore();
    }
  });

  test("clears the path on success so the next failure starts from the first window", async () => {
    const timers = installFakeTimers();
    const backoff = createApiPathBackoff({ random: () => 0.5 });
    try {
      backoff.reportFailure("/plans");
      const held = backoff.wait("/plans");
      backoff.reportAnswered("/plans");
      await held;
      expect(timers.nextDelay()).toBeNull();

      backoff.reportFailure("/plans");
      expect(timers.nextDelay()).toBe(300);
    } finally {
      backoff.reset();
      timers.restore();
    }
  });

  test("rejects a waiter whose caller aborts", async () => {
    const timers = installFakeTimers();
    const backoff = createApiPathBackoff({ random: () => 0.5 });
    try {
      backoff.reportFailure("/plans");
      const controller = new AbortController();
      const held = backoff.wait("/plans", controller.signal);
      controller.abort();
      await expect(held).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      backoff.reset();
      timers.restore();
    }
  });
});
