import { describe, expect, test } from "bun:test";
import {
  BytePacer,
  captureBudget,
  DEGRADE_RECOVER_MS,
  DegradeLadder,
  deviceMetrics,
  nextFrameSlot,
  SLOW_REPORT_HOLD_MS,
  SUSTAINED_LAG_MS,
  screencastSize,
  viewerBudget,
} from "../pacer.ts";

describe("stream budgets", () => {
  test("desktop and phone are both q50 ≤ 72 fps by default", () => {
    expect(viewerBudget({ kind: "desktop", degradeStep: 0 })).toEqual({ quality: 50, maxFps: 72, scale: 1 });
    expect(viewerBudget({ kind: "phone", degradeStep: 0 })).toEqual({ quality: 50, maxFps: 72, scale: 1 });
  });

  test("the ladder lowers quality, then resolution, then fps", () => {
    expect(viewerBudget({ kind: "desktop", degradeStep: 1 })).toEqual({ quality: 35, maxFps: 72, scale: 1 });
    expect(viewerBudget({ kind: "desktop", degradeStep: 2 })).toEqual({ quality: 35, maxFps: 72, scale: 0.75 });
    expect(viewerBudget({ kind: "desktop", degradeStep: 3 })).toEqual({ quality: 35, maxFps: 36, scale: 0.75 });
  });

  test("capture takes the least-degraded viewer, so one congested viewer never degrades the others", () => {
    expect(
      captureBudget([
        viewerBudget({ kind: "desktop", degradeStep: 0 }),
        viewerBudget({ kind: "desktop", degradeStep: 3 }),
      ]),
    ).toEqual({ quality: 50, maxFps: 72, scale: 1 });
    expect(captureBudget([])).toBeNull();
  });

  test("capture runs at device scale 1 and within 2.4 MP", () => {
    expect(deviceMetrics({ width: 390, height: 844, dpr: 3, kind: "phone" })).toEqual({
      width: 390,
      height: 844,
      deviceScaleFactor: 1,
      mobile: true,
    });
    const big = deviceMetrics({ width: 3840, height: 2400, dpr: 2, kind: "desktop" });
    expect(big.deviceScaleFactor).toBe(1);
    const size = screencastSize(big, { quality: 50, maxFps: 62, scale: 1 });
    expect(size.maxWidth * size.maxHeight).toBeLessThanOrEqual(2_400_000);
  });

  test("slots advance exactly 1000/62 ms with no drift; a far-behind viewer restarts from now", () => {
    expect(nextFrameSlot(Number.NEGATIVE_INFINITY, 1_000, 62)).toBe(1_000);
    let slot = 1_000;
    for (let i = 0; i < 620; i += 1) slot = nextFrameSlot(slot, slot + 3, 62);
    expect(slot).toBeCloseTo(1_000 + 10_000, 6);
    // A late timer keeps the cadence (slot in the past, still on the grid).
    expect(nextFrameSlot(1_000, 1_020, 62)).toBeCloseTo(1_000 + 1_000 / 62, 6);
    expect(nextFrameSlot(1_000, 1_100, 62)).toBe(1_100);
  });

  test("a viewer reporting slow every 2 s stays degraded; once it stops, the step returns", () => {
    const ladder = new DegradeLadder();
    expect(ladder.congested(10_000, true)).toBe(true);
    for (let now = 10_000; now < 16_000; now += 250) {
      if ((now - 10_000) % 2_000 === 0) ladder.congested(now, true);
      expect(ladder.tick(now)).toBe(false);
    }
    expect(ladder.step).toBeGreaterThanOrEqual(1);
    let now = 16_000;
    while (ladder.step > 0 && now < 20_000) {
      now += 250;
      ladder.tick(now);
    }
    expect(ladder.step).toBe(0);
    expect(now).toBeLessThanOrEqual(14_000 + SLOW_REPORT_HOLD_MS + 1_000);
  });

  test("a short backlog burst never steps down, even from a degraded step", () => {
    const ladder = new DegradeLadder();
    expect(ladder.congested(5_000, true)).toBe(true);
    for (let now = 7_000; now < 7_000 + SUSTAINED_LAG_MS; now += 50) expect(ladder.congested(now)).toBe(false);
    expect(ladder.step).toBe(1);
  });

  test("a single short congestion burst never steps down", () => {
    const ladder = new DegradeLadder();
    for (let now = 10_000; now < 10_000 + SUSTAINED_LAG_MS; now += 50) expect(ladder.congested(now)).toBe(false);
    // Quiet longer than the recover window ends the streak; the next burst starts over.
    expect(ladder.congested(10_000 + SUSTAINED_LAG_MS + DEGRADE_RECOVER_MS + 1)).toBe(false);
    expect(ladder.step).toBe(0);
    // A signal that already measured lasting lag (viewer 400+ ms behind) steps down at once.
    expect(ladder.congested(20_000, true)).toBe(true);
    expect(ladder.step).toBe(1);
  });

  test("sustained congestion steps down at most once a second; step 3 returns to 0 within 1 s of quiet", () => {
    const ladder = new DegradeLadder();
    const steps: number[] = [];
    // Backlogged on every 72 Hz pump for 2.6 s.
    let last = 0;
    for (let now = 9_500; now <= 12_100; now += 14) {
      last = now;
      if (ladder.congested(now)) steps.push(now);
    }
    expect(steps).toHaveLength(3);
    expect(steps[0]).toBeGreaterThanOrEqual(10_000);
    expect((steps[1] ?? 0) - (steps[0] ?? 0)).toBeGreaterThanOrEqual(1_000);
    expect(ladder.step).toBe(3);
    expect(ladder.tick(last + DEGRADE_RECOVER_MS - 1)).toBe(false);
    let now = last;
    while (ladder.step > 0 && now < last + 2_000) {
      now += 250;
      ladder.tick(now);
    }
    expect(ladder.step).toBe(0);
    expect(now - last).toBeLessThanOrEqual(1_000);
  });
});

describe("bytes-fitted pacing", () => {
  test("startup uses defaults; one MB/s lowers bytes before fps", () => {
    const p = new BytePacer();
    expect(p.budget("desktop")).toEqual({ quality: 50, scale: 1, maxFps: 72 });
    p.observeFrame(30_000, { quality: 50, scale: 1, maxFps: 72 });
    p.sent(30_000, 0, 0.1, -1);
    p.drained(30);
    const b = p.budget("desktop");
    expect(b.maxFps).toBeGreaterThanOrEqual(61);
    expect(b.quality).toBeLessThan(50);
    expect(b.scale).toBeLessThan(1);
    expect(b.maxFps * p.frameBytes(b)).toBeLessThanOrEqual(800_000);
    // Once Chrome returns the smaller setting, use its measured size.
    p.observeFrame(11_000, b);
    const measured = p.budget("desktop");
    expect(measured.maxFps).toBe(72);
    expect(measured.maxFps * p.frameBytes(measured)).toBeLessThanOrEqual(800_000);
  });
  test("idle holds the estimate; a second of sends accepted at once restores the full budget", () => {
    const p = new BytePacer();
    p.observeFrame(30_000, { quality: 50, scale: 1, maxFps: 72 });
    p.sent(30_000, 0, 0.1, -1);
    p.drained(30);
    const before = p.budget("desktop");
    expect(before.quality).toBeLessThan(50);
    expect(p.budget("desktop")).toEqual(before);
    for (let t = 60_000; t < 61_100; t += 14) p.sent(30_000, t, t + 1, 30_000);
    expect(p.budget("desktop")).toEqual({ quality: 50, scale: 1, maxFps: 72 });
  });
  test("a send accepted at once is not a throughput sample, however short it took", () => {
    const p = new BytePacer();
    p.observeFrame(60_000, { quality: 50, scale: 1, maxFps: 72 });
    for (let t = 0; t < 500; t += 14) p.sent(60_000, t, t + 1, 60_000);
    expect(p.drainBytesPerSecond).toBe(Number.POSITIVE_INFINITY);
    // A blocked send right after still measures the link, and nearby accepted sends keep that estimate.
    p.sent(60_000, 600, 600.1, -1);
    p.drained(660);
    p.sent(60_000, 700, 701, 60_000);
    expect(p.drainBytesPerSecond).toBe(1_000_000);
  });
  test("a backpressured send is measured through drain, without idle time", () => {
    const p = new BytePacer();
    p.sent(30_000, 60_000, 60_001, -1);
    p.drained(60_030);
    expect(p.drainBytesPerSecond).toBe(1_000_000);
    p.drained(120_000);
    expect(p.drainBytesPerSecond).toBe(1_000_000);
  });
});
