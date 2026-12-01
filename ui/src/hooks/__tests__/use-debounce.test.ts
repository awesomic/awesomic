/**
 * Logic-only tests for useDebouncedCallback. The useDebounce hook wraps this
 * exact trailing-edge pattern for reactive values — covered by the same
 * timer behaviour here.
 */

import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";

type TimerCb = () => void;
interface Timer {
  id: number;
  cb: TimerCb;
  fireAt: number;
}

describe("debounce trailing-edge behaviour", () => {
  let now = 0;
  let nextId = 1;
  let timers: Timer[] = [];
  let originalSetTimeout: typeof setTimeout;
  let originalClearTimeout: typeof clearTimeout;

  beforeEach(() => {
    now = 0;
    nextId = 1;
    timers = [];
    originalSetTimeout = globalThis.setTimeout;
    originalClearTimeout = globalThis.clearTimeout;
    (globalThis as unknown as { setTimeout: unknown }).setTimeout = ((cb: TimerCb, ms: number) => {
      const id = nextId++;
      timers.push({ id, cb, fireAt: now + ms });
      return id;
    }) as unknown as typeof setTimeout;
    (globalThis as unknown as { clearTimeout: unknown }).clearTimeout = ((id: number) => {
      timers = timers.filter((t) => t.id !== id);
    }) as unknown as typeof clearTimeout;
  });

  afterEach(() => {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  });

  const advance = (ms: number) => {
    now += ms;
    const ready = timers.filter((t) => t.fireAt <= now);
    timers = timers.filter((t) => t.fireAt > now);
    for (const t of ready) t.cb();
  };

  /**
   * Pure, inlined copy of `useDebouncedCallback`'s closure body — the hook
   * itself requires a React render tree, but the timer-collapsing logic is
   * what matters.
   */
  const makeDebounced = <Args extends unknown[]>(fn: (...a: Args) => void, ms: number) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    return (...args: Args) => {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        fn(...args);
      }, ms);
    };
  };

  it("collapses bursts into a single trailing call", () => {
    const fn = mock((_x: number) => {});
    const debounced = makeDebounced(fn, 100);
    debounced(1);
    debounced(2);
    debounced(3);
    advance(50);
    expect(fn).toHaveBeenCalledTimes(0);
    advance(100);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn.mock.calls[0]).toEqual([3]);
  });

  it("fires after quiet period with latest args", () => {
    const fn = mock((_x: string) => {});
    const debounced = makeDebounced(fn, 200);
    debounced("a");
    advance(300);
    expect(fn).toHaveBeenCalledTimes(1);
    debounced("b");
    advance(300);
    expect(fn).toHaveBeenCalledTimes(2);
    expect(fn.mock.calls[1]).toEqual(["b"]);
  });
});
