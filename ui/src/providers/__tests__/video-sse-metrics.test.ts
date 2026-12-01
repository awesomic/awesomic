/**
 * These wire-visible literals are queried by an operator dashboard, so they
 * are deliberately pinned against accidental changes or cardinality growth.
 */
import { describe, expect, it } from "bun:test";
import { reconnectAttemptBucket, reconnectBackoffBucket, VIDEO_SSE_RECONNECT_METRIC } from "../video-sse-metrics";

describe("video SSE reconnect metrics", () => {
  it("buckets reconnect attempts", () => {
    expect(reconnectAttemptBucket(1)).toBe("1");
    expect(reconnectAttemptBucket(2)).toBe("2-3");
    expect(reconnectAttemptBucket(3)).toBe("2-3");
    expect(reconnectAttemptBucket(4)).toBe("4+");
    expect(reconnectAttemptBucket(9)).toBe("4+");
  });

  it("buckets the real reconnect backoff sequence", () => {
    expect(reconnectBackoffBucket(3_000)).toBe("3s");
    expect(reconnectBackoffBucket(6_000)).toBe("6-12s");
    expect(reconnectBackoffBucket(12_000)).toBe("6-12s");
    expect(reconnectBackoffBucket(24_000)).toBe("24-30s");
    expect(reconnectBackoffBucket(30_000)).toBe("24-30s");
  });

  it("keeps attempt and backoff buckets aligned across the real sequence", () => {
    const sequence = [
      { attempt: 1, backoffMs: 3_000, expected: ["1", "3s"] },
      { attempt: 2, backoffMs: 6_000, expected: ["2-3", "6-12s"] },
      { attempt: 3, backoffMs: 12_000, expected: ["2-3", "6-12s"] },
      { attempt: 4, backoffMs: 24_000, expected: ["4+", "24-30s"] },
      { attempt: 5, backoffMs: 30_000, expected: ["4+", "24-30s"] },
    ] as const;

    for (const { attempt, backoffMs, expected } of sequence) {
      expect([reconnectAttemptBucket(attempt), reconnectBackoffBucket(backoffMs)]).toEqual(expected);
    }
  });

  it("pins the metric key", () => {
    expect(VIDEO_SSE_RECONNECT_METRIC).toBe("video_sse.reconnect_attempt");
  });

  it("keeps both bucket sets bounded to the documented literals", () => {
    const attemptBuckets = new Set(Array.from({ length: 9 }, (_, index) => reconnectAttemptBucket(index + 1)));
    const backoffBuckets = new Set(
      Array.from({ length: 30 }, (_, index) => reconnectBackoffBucket((index + 1) * 1_000)),
    );

    expect([...attemptBuckets]).toEqual(["1", "2-3", "4+"]);
    expect([...backoffBuckets]).toEqual(["3s", "6-12s", "24-30s"]);
  });
});
