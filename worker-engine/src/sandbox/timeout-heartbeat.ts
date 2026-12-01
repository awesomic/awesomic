// Keep a sandbox session alive for the full duration of a long-running turn.
// Vercel's timeout extension is additive, so every beat re-plans from the
// provider-owned creation time and cumulative timeout instead of blindly adding.

import type { SandboxHandle } from "./backend.ts";
import { SANDBOX_CHECKOUT_TIMEOUT_MS } from "./lifecycle.ts";
import { ensureSandboxTimeoutRemaining } from "./timeout-deadline.ts";

export const HEARTBEAT_INTERVAL_MS = 10 * 60 * 1000;
export const HEARTBEAT_TARGET_REMAINING_MS = SANDBOX_CHECKOUT_TIMEOUT_MS;

export interface HeartbeatScheduler {
  set(fn: () => void, ms: number): ReturnType<typeof setInterval>;
  clear(handle: ReturnType<typeof setInterval>): void;
}

export interface SandboxTimeoutHeartbeatOptions {
  intervalMs?: number;
  targetRemainingMs?: number;
  scheduler?: HeartbeatScheduler;
  now?: () => number;
  onError?: (err: unknown) => void;
}

export interface SandboxTimeoutHeartbeat {
  stop(): void;
}

const defaultScheduler: HeartbeatScheduler = {
  set(fn, ms) {
    const handle = setInterval(fn, ms);
    handle.unref?.();
    return handle;
  },
  clear(handle) {
    clearInterval(handle);
  },
};

export function startSandboxTimeoutHeartbeat(
  sandbox: Pick<SandboxHandle, "extendTimeout" | "getTimeoutSnapshot">,
  options: SandboxTimeoutHeartbeatOptions = {},
): SandboxTimeoutHeartbeat {
  const intervalMs = options.intervalMs ?? HEARTBEAT_INTERVAL_MS;
  const targetRemainingMs = options.targetRemainingMs ?? HEARTBEAT_TARGET_REMAINING_MS;
  const scheduler = options.scheduler ?? defaultScheduler;
  const now = options.now ?? Date.now;
  let extensionInFlight = false;
  let stopped = false;
  let handle: ReturnType<typeof setInterval> | null = null;

  function stop(): void {
    if (stopped) return;
    stopped = true;
    if (handle !== null) {
      scheduler.clear(handle);
      handle = null;
    }
  }

  function beat(): void {
    if (stopped || extensionInFlight) return;
    extensionInFlight = true;
    void ensureSandboxTimeoutRemaining(sandbox, targetRemainingMs, now)
      .catch((error) => options.onError?.(error))
      .finally(() => {
        extensionInFlight = false;
      });
  }

  handle = scheduler.set(beat, intervalMs);
  return { stop };
}
