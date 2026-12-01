export const API_NETWORK_BACKOFF_BASE_MS = 300;
export const API_NETWORK_BACKOFF_FACTOR = 3;
export const API_NETWORK_BACKOFF_CAP_MS = 30_000;
export const API_NETWORK_BACKOFF_JITTER_RATIO = 0.2;

export interface ApiNetworkBackoffSnapshot {
  degraded: boolean;
  failureRound: number;
  retryDelayMs: number | null;
}

export interface ApiNetworkPermit {
  readonly epoch: number;
  readonly probe: boolean;
}

interface ApiNetworkBackoffOptions {
  random?: () => number;
  setTimeout?: typeof globalThis.setTimeout;
  clearTimeout?: typeof globalThis.clearTimeout;
}

const HEALTHY_SNAPSHOT: ApiNetworkBackoffSnapshot = {
  degraded: false,
  failureRound: 0,
  retryDelayMs: null,
};

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted", "AbortError");
}

export function apiNetworkBackoffDelayMs(failureRound: number, randomValue: number): number {
  const round = Math.max(1, Math.floor(failureRound));
  const nominal = Math.min(
    API_NETWORK_BACKOFF_CAP_MS,
    API_NETWORK_BACKOFF_BASE_MS * API_NETWORK_BACKOFF_FACTOR ** (round - 1),
  );
  const boundedRandom = Math.min(1, Math.max(0, randomValue));
  const jitterMultiplier = 1 - API_NETWORK_BACKOFF_JITTER_RATIO + 2 * API_NETWORK_BACKOFF_JITTER_RATIO * boundedRandom;
  return Math.min(API_NETWORK_BACKOFF_CAP_MS, Math.round(nominal * jitterMultiplier));
}

export function createApiNetworkBackoff(options: ApiNetworkBackoffOptions = {}) {
  const random = options.random ?? Math.random;
  const schedule = options.setTimeout;
  const cancel = options.clearTimeout;
  const subscribers = new Set<() => void>();
  const waiters = new Set<() => void>();
  let snapshot = HEALTHY_SNAPSHOT;
  let epoch = 0;
  let probeInFlight = false;
  let retryTimer: ReturnType<typeof globalThis.setTimeout> | null = null;

  function publish(next: ApiNetworkBackoffSnapshot): void {
    snapshot = next;
    for (const subscriber of subscribers) subscriber();
  }

  function wakeWaiters(): void {
    const pending = [...waiters];
    waiters.clear();
    for (const wake of pending) wake();
  }

  function clearRetryTimer(): void {
    if (retryTimer === null) return;
    (cancel ?? globalThis.clearTimeout)(retryTimer);
    retryTimer = null;
  }

  function waitForStateChange(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    return new Promise<void>((resolve, reject) => {
      const finish = () => {
        signal?.removeEventListener("abort", onAbort);
        waiters.delete(finish);
        resolve();
      };
      const onAbort = () => {
        waiters.delete(finish);
        reject(abortReason(signal as AbortSignal));
      };
      waiters.add(finish);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  function scheduleRetryWindow(): void {
    const failureRound = snapshot.failureRound + 1;
    const retryDelayMs = apiNetworkBackoffDelayMs(failureRound, random());
    publish({ degraded: true, failureRound, retryDelayMs });
    retryTimer = (schedule ?? globalThis.setTimeout)(() => {
      retryTimer = null;
      publish({ degraded: true, failureRound, retryDelayMs: null });
      wakeWaiters();
    }, retryDelayMs);
  }

  async function acquire(signal?: AbortSignal): Promise<ApiNetworkPermit> {
    for (;;) {
      signal?.throwIfAborted();
      if (!snapshot.degraded) return { epoch, probe: false };
      if (retryTimer === null && !probeInFlight) {
        probeInFlight = true;
        return { epoch, probe: true };
      }
      await waitForStateChange(signal);
    }
  }

  function reportFailure(permit: ApiNetworkPermit): void {
    if (permit.epoch !== epoch) return;
    if (permit.probe) probeInFlight = false;
    if (snapshot.degraded && !permit.probe) return;
    if (retryTimer === null) scheduleRetryWindow();
    wakeWaiters();
  }

  function reportSuccess(permit: ApiNetworkPermit): void {
    if (permit.epoch !== epoch) return;
    if (!snapshot.degraded) return;
    epoch += 1;
    probeInFlight = false;
    clearRetryTimer();
    if (snapshot.degraded) publish(HEALTHY_SNAPSHOT);
    wakeWaiters();
  }

  function release(permit: ApiNetworkPermit): void {
    if (permit.epoch !== epoch || !permit.probe) return;
    probeInFlight = false;
    wakeWaiters();
  }

  function reset(): void {
    epoch += 1;
    probeInFlight = false;
    clearRetryTimer();
    if (snapshot !== HEALTHY_SNAPSHOT) publish(HEALTHY_SNAPSHOT);
    wakeWaiters();
  }

  return {
    acquire,
    getSnapshot: () => snapshot,
    release,
    reportFailure,
    reportSuccess,
    reset,
    subscribe(listener: () => void) {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
  };
}

export const apiNetworkBackoff = createApiNetworkBackoff();

interface ApiPathBackoffState {
  failureRound: number;
  retryTimer: ReturnType<typeof globalThis.setTimeout> | null;
  waiters: Set<() => void>;
}

/**
 * Backoff for one request path whose server answered with an error. The API
 * host is reachable, so only that path waits; other reads and the
 * reconnect banner stay untouched.
 */
export function createApiPathBackoff(options: ApiNetworkBackoffOptions = {}) {
  const random = options.random ?? Math.random;
  const schedule = options.setTimeout;
  const cancel = options.clearTimeout;
  const paths = new Map<string, ApiPathBackoffState>();

  function wake(state: ApiPathBackoffState): void {
    const pending = [...state.waiters];
    state.waiters.clear();
    for (const finish of pending) finish();
  }

  /** Null when the path is not backing off, so a healthy request adds no async hop. */
  function wait(path: string, signal?: AbortSignal): Promise<void> | null {
    signal?.throwIfAborted();
    const state = paths.get(path);
    if (!state || state.retryTimer === null) return null;
    return new Promise<void>((resolve, reject) => {
      const finish = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        state.waiters.delete(finish);
        reject(abortReason(signal as AbortSignal));
      };
      state.waiters.add(finish);
      signal?.addEventListener("abort", onAbort, { once: true });
    }).then(() => wait(path, signal) ?? undefined);
  }

  function reportFailure(path: string): void {
    let state = paths.get(path);
    if (!state) {
      state = { failureRound: 0, retryTimer: null, waiters: new Set() };
      paths.set(path, state);
    }
    if (state.retryTimer !== null) return;
    const opened = state;
    opened.failureRound += 1;
    opened.retryTimer = (schedule ?? globalThis.setTimeout)(
      () => {
        opened.retryTimer = null;
        wake(opened);
      },
      apiNetworkBackoffDelayMs(opened.failureRound, random()),
    );
  }

  function clear(path: string, state: ApiPathBackoffState): void {
    if (state.retryTimer !== null) (cancel ?? globalThis.clearTimeout)(state.retryTimer);
    state.retryTimer = null;
    paths.delete(path);
    wake(state);
  }

  return {
    wait,
    reportFailure,
    /** Any non-5xx answer (2xx, 4xx) means the path's server side is up again: the next request goes now. */
    reportAnswered(path: string): void {
      const state = paths.get(path);
      if (state) clear(path, state);
    },
    reset(): void {
      for (const [path, state] of [...paths]) clear(path, state);
    },
  };
}

export const apiPathBackoff = createApiPathBackoff();
