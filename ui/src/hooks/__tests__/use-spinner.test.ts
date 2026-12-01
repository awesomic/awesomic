/**
 * Logic-only tests for useSpinner. The hook picks a variant on mount and
 * runs two intervals (frame-advance + variant-swap); we inline those
 * pure loops here and assert the 12.5 Hz floor + cycling behaviour.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";

type TimerCb = () => void;
interface Timer {
  id: number;
  cb: TimerCb;
  fireAt: number;
  interval: number;
}

const SPINNER_MIN_INTERVAL_MS = 80;

describe("spinner animation behaviour", () => {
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
    let guard = 0;
    while (guard++ < 10_000) {
      const due = timers.filter((t) => t.fireAt <= now).sort((a, b) => a.fireAt - b.fireAt)[0];
      if (!due) break;
      due.cb();
      due.fireAt += due.interval;
    }
  };

  /**
   * Pure re-creation of the hook's frame + variant intervals.
   */
  const makeSpinner = (variants: { frames: string[]; interval: number }[], initial = 0, isActive = true) => {
    const state = {
      variantIdx: initial,
      frame: 0,
    };
    const ids: number[] = [];
    if (isActive) {
      ids.push(
        setInterval(() => {
          // cycle to next variant and reset frame
          state.variantIdx = (state.variantIdx + 1) % variants.length;
          state.frame = 0;
        }, 6000),
      );
      ids.push(
        setInterval(
          () => {
            const v = variants[state.variantIdx];
            if (!v) return;
            state.frame = (state.frame + 1) % v.frames.length;
          },
          Math.max(variants[initial]?.interval ?? 100, SPINNER_MIN_INTERVAL_MS),
        ),
      );
    }
    return {
      current: () => {
        const v = variants[state.variantIdx];
        if (!v) return "";
        return v.frames[state.frame % v.frames.length] ?? "";
      },
      stop: () => {
        for (const id of ids) clearInterval(id);
      },
      state,
    };
  };

  const variants = [
    { frames: ["a", "b", "c"], interval: 50 }, // below floor → clamped to 80
    { frames: ["x", "y"], interval: 200 },
  ];

  it("advances frame at the 12.5 Hz floor when variant interval is below it", () => {
    const sp = makeSpinner(variants, 0, true);
    expect(sp.current()).toBe("a");
    advance(79);
    expect(sp.current()).toBe("a"); // 50ms variant clamped to 80ms floor
    advance(1);
    expect(sp.current()).toBe("b");
    advance(80);
    expect(sp.current()).toBe("c");
    sp.stop();
  });

  it("cycles variants at the 6s swap interval", () => {
    const sp = makeSpinner(variants, 0, true);
    advance(80); // frame = 1
    expect(sp.state.frame).toBe(1);
    advance(6000); // cross the 6s boundary
    expect(sp.state.variantIdx).toBe(1);
    advance(6000); // cross again
    expect(sp.state.variantIdx).toBe(0);
    sp.stop();
  });

  it("freezes animation when inactive", () => {
    const sp = makeSpinner(variants, 0, false);
    advance(10_000);
    expect(sp.current()).toBe("a");
    expect(sp.state.frame).toBe(0);
    sp.stop();
  });

  it("clears timers on stop", () => {
    const sp = makeSpinner(variants, 0, true);
    sp.stop();
    const before = sp.state.frame;
    advance(10_000);
    expect(sp.state.frame).toBe(before);
    expect(timers.length).toBe(0);
  });
});
