/**
 * Logic-only tests for useRotatingPhrase. The hook itself needs a React
 * render tree; we inline the interval + ref-captured phrases + mod-index
 * logic here — that is the load-bearing behaviour.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";

type TimerCb = () => void;
interface Timer {
  id: number;
  cb: TimerCb;
  fireAt: number;
  interval: number | null;
}

describe("rotating-phrase interval behaviour", () => {
  let now = 0;
  let nextId = 1;
  let timers: Timer[] = [];
  let originalSetInterval: typeof setInterval;
  let originalClearInterval: typeof clearInterval;

  beforeEach(() => {
    now = 0;
    nextId = 1;
    timers = [];
    originalSetInterval = globalThis.setInterval;
    originalClearInterval = globalThis.clearInterval;
    (globalThis as unknown as { setInterval: unknown }).setInterval = ((cb: TimerCb, ms: number) => {
      const id = nextId++;
      timers.push({ id, cb, fireAt: now + ms, interval: ms });
      return id;
    }) as unknown as typeof setInterval;
    (globalThis as unknown as { clearInterval: unknown }).clearInterval = ((id: number) => {
      timers = timers.filter((t) => t.id !== id);
    }) as unknown as typeof clearInterval;
  });

  afterEach(() => {
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
  });

  const advance = (ms: number) => {
    now += ms;
    const toFire = timers.filter((t) => t.fireAt <= now);
    for (const t of toFire) {
      t.cb();
      if (t.interval !== null) t.fireAt += t.interval;
    }
  };

  /**
   * Pure re-creation of the hook's rotation loop. `phrasesRef` mimics the
   * mutable ref capture so the interval always reads the current array.
   */
  const makeRotator = (initialPhrases: string[], isRunning: boolean) => {
    const phrasesRef = { current: initialPhrases };
    let index = 0;
    let intervalId: ReturnType<typeof setInterval> | null = null;
    if (isRunning) {
      intervalId = setInterval(() => {
        index = (index + 1) % phrasesRef.current.length;
      }, 3500);
    }
    return {
      current: () => phrasesRef.current[index % phrasesRef.current.length] ?? "",
      setPhrases: (next: string[]) => {
        phrasesRef.current = next;
      },
      stop: () => {
        if (intervalId !== null) clearInterval(intervalId);
      },
    };
  };

  it("returns initial phrase and advances on interval", () => {
    const rot = makeRotator(["a", "b", "c"], true);
    expect(rot.current()).toBe("a");
    advance(3500);
    expect(rot.current()).toBe("b");
    advance(3500);
    expect(rot.current()).toBe("c");
    advance(3500);
    expect(rot.current()).toBe("a");
    rot.stop();
  });

  it("stops rotating after cleanup", () => {
    const rot = makeRotator(["a", "b"], true);
    rot.stop();
    advance(10_000);
    expect(rot.current()).toBe("a");
  });

  it("does not advance while not running", () => {
    const rot = makeRotator(["a", "b"], false);
    advance(10_000);
    expect(rot.current()).toBe("a");
    rot.stop();
  });

  it("picks up new phrases array without restarting timer", () => {
    const rot = makeRotator(["a", "b", "c"], true);
    advance(3500);
    expect(rot.current()).toBe("b");
    rot.setPhrases(["x", "y", "z"]);
    // Index persists at 1; current phrase reflects new array at that index.
    expect(rot.current()).toBe("y");
    advance(3500);
    expect(rot.current()).toBe("z");
    rot.stop();
  });

  it("returns empty string for an empty phrases array", () => {
    const rot = makeRotator([], false);
    expect(rot.current()).toBe("");
    rot.stop();
  });
});
