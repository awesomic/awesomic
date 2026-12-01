type TimerCallback = () => void;

interface FakeTimer {
  id: number;
  callback: TimerCallback;
  fireAt: number;
}

export interface FakeTimers {
  advanceBy(ms: number): void;
  nextDelay(): number | null;
  restore(): void;
}

/**
 * Test-only deterministic timers for retry/debounce paths. Install them only
 * around the affected case: Bun's module mocks and DOM globals are process
 * scoped, so a suite-wide fake clock would make unrelated tests flaky.
 */
export function installFakeTimers(): FakeTimers {
  let now = 0;
  let nextTimerId = 1;
  let timers: FakeTimer[] = [];
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;

  (globalThis as unknown as { setTimeout: unknown }).setTimeout = ((callback: TimerCallback, ms: number) => {
    const id = nextTimerId++;
    timers.push({ id, callback, fireAt: now + ms });
    return id;
  }) as unknown as typeof setTimeout;
  (globalThis as unknown as { clearTimeout: unknown }).clearTimeout = ((id: number) => {
    timers = timers.filter((timer) => timer.id !== id);
  }) as unknown as typeof clearTimeout;

  return {
    advanceBy(ms) {
      now += ms;
      const ready = timers.filter((timer) => timer.fireAt <= now);
      timers = timers.filter((timer) => timer.fireAt > now);
      for (const timer of ready) timer.callback();
    },
    nextDelay() {
      if (!timers.length) return null;
      return Math.min(...timers.map((timer) => timer.fireAt)) - now;
    },
    restore() {
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
    },
  };
}
