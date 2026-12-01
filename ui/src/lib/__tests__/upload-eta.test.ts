import { describe, expect, it } from "bun:test";
import {
  createUploadRateTracker,
  ETA_MIN_SAMPLING_MS,
  formatUploadEta,
  sampleUploadRate,
  type UploadRateTracker,
} from "../upload-eta";

/**
 * The estimate exists to replace a dead spinner on a slow link, so every test
 * here is about a claim the user reads: it must not appear before it is
 * trustworthy, and it must disappear the moment it stops being true.
 */

const START = 1_000_000;

function feed(tracker: UploadRateTracker, samples: ReadonlyArray<{ loaded: number; at: number }>): UploadRateTracker {
  let next = tracker;
  for (const sample of samples) next = sampleUploadRate(next, sample.loaded, sample.at);
  return next;
}

/** ~9 Mbps in bytes/sec — the measured Production upstream from the incident. */
const NINE_MBPS = 1_126_250;

describe("upload ETA sampling", () => {
  it("stays silent until 15 seconds of samples exist", () => {
    let tracker = createUploadRateTracker(START);
    // 14.9s of perfectly steady progress is still not enough.
    tracker = feed(tracker, [
      { loaded: NINE_MBPS * 5, at: START + 5_000 },
      { loaded: NINE_MBPS * 10, at: START + 10_000 },
      { loaded: NINE_MBPS * 14.9, at: START + 14_900 },
    ]);
    expect(tracker.bytesPerSecond).toBeNull();

    tracker = sampleUploadRate(tracker, NINE_MBPS * 15, START + ETA_MIN_SAMPLING_MS);
    expect(tracker.bytesPerSecond).not.toBeNull();
  });

  it("estimates a 512 MiB upload on a 9 Mbps link within a sane range", () => {
    const total = 512 * 1024 * 1024;
    let tracker = createUploadRateTracker(START);
    for (let second = 1; second <= 20; second += 1) {
      tracker = sampleUploadRate(tracker, NINE_MBPS * second, START + second * 1_000);
    }
    const remaining = total - NINE_MBPS * 20;
    const seconds = remaining / (tracker.bytesPerSecond ?? 1);
    // The real answer is about eight minutes; assert the band, not a fragile point.
    expect(seconds).toBeGreaterThan(6 * 60);
    expect(seconds).toBeLessThan(10 * 60);
  });

  it("drops the estimate when throughput becomes unstable", () => {
    let tracker = createUploadRateTracker(START);
    for (let second = 1; second <= 20; second += 1) {
      tracker = sampleUploadRate(tracker, NINE_MBPS * second, START + second * 1_000);
    }
    expect(tracker.bytesPerSecond).not.toBeNull();

    // A stall then a burst: the honest answer is "I don't know" rather than a
    // number that swings by minutes between renders.
    tracker = sampleUploadRate(tracker, NINE_MBPS * 20, START + 21_000);
    tracker = sampleUploadRate(tracker, NINE_MBPS * 20, START + 22_000);
    tracker = sampleUploadRate(tracker, NINE_MBPS * 40, START + 23_000);
    expect(tracker.unstable).toBe(true);
    expect(tracker.bytesPerSecond).toBeNull();
  });

  it("resets to silence on retry rollback and re-earns the estimate", () => {
    let tracker = createUploadRateTracker(START);
    for (let second = 1; second <= 20; second += 1) {
      tracker = sampleUploadRate(tracker, NINE_MBPS * second, START + second * 1_000);
    }
    expect(tracker.bytesPerSecond).not.toBeNull();

    // A failed part rolls transmitted bytes backwards; the previous rate
    // described a transfer that no longer exists. Sampling must restart from
    // this instant — not merely age out of the rolling window, which would
    // keep a stale rate alive for another ten seconds.
    tracker = sampleUploadRate(tracker, NINE_MBPS * 5, START + 21_000);
    expect(tracker.bytesPerSecond).toBeNull();
    expect(tracker.startedAt).toBe(START + 21_000);
    expect(tracker.samples).toHaveLength(1);

    // Immediately after the rollback the tracker must still be silent even
    // when fed a full window of steady samples, because the 15-second clock
    // restarted rather than continuing from the original start.
    let stillSilent = tracker;
    for (let ms = 22_000; ms <= 30_000; ms += 1_000) {
      stillSilent = sampleUploadRate(stillSilent, NINE_MBPS * (5 + (ms - 21_000) / 1_000), START + ms);
    }
    expect(stillSilent.bytesPerSecond).toBeNull();

    for (let second = 22; second <= 40; second += 1) {
      tracker = sampleUploadRate(tracker, NINE_MBPS * (second - 16), START + second * 1_000);
    }
    expect(tracker.bytesPerSecond).not.toBeNull();
  });

  it("never returns a negative or infinite rate from duplicate timestamps", () => {
    let tracker = createUploadRateTracker(START);
    for (let second = 1; second <= 20; second += 1) {
      tracker = sampleUploadRate(tracker, NINE_MBPS * second, START + second * 1_000);
    }
    // Two progress events in the same millisecond must not divide by zero.
    tracker = sampleUploadRate(tracker, NINE_MBPS * 21, START + 20_000);
    const rate = tracker.bytesPerSecond;
    if (rate !== null) {
      expect(Number.isFinite(rate)).toBe(true);
      expect(rate).toBeGreaterThan(0);
    }
  });
});

describe("upload ETA formatting", () => {
  it("says nothing when there is no trustworthy estimate", () => {
    expect(formatUploadEta(null)).toBeNull();
  });

  it("marks the estimate as approximate rather than a promise", () => {
    const label = formatUploadEta(8 * 60);
    expect(label).not.toBeNull();
    expect(label).toContain("about");
  });

  it("rounds to units a person reads, not raw seconds", () => {
    expect(formatUploadEta(45)).toBe("about 45 seconds left");
    expect(formatUploadEta(90)).toBe("about 2 minutes left");
    expect(formatUploadEta(8 * 60)).toBe("about 8 minutes left");
  });

  it("crosses the minute boundary after rounding, not before", () => {
    // 57.5s rounds to 60 on the 5-second grid; "about 60 seconds left" reads
    // as sloppy, so the minutes branch has to win.
    expect(formatUploadEta(57.4)).toBe("about 55 seconds left");
    expect(formatUploadEta(57.5)).toBe("about 1 minute left");
    expect(formatUploadEta(59.9)).toBe("about 1 minute left");
    expect(formatUploadEta(60)).toBe("about 1 minute left");
  });

  it("collapses a nearly-finished upload instead of counting to zero", () => {
    expect(formatUploadEta(3)).toBe("almost done");
    expect(formatUploadEta(0)).toBe("almost done");
  });

  it("refuses to name an absurd estimate", () => {
    // A 2 GiB file on a barely-alive link can compute to many hours; showing
    // "about 47 hours left" reads as a bug, so suppress it.
    expect(formatUploadEta(60 * 60 * 25)).toBeNull();
  });
});
