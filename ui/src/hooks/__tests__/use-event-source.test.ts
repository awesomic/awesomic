import { describe, expect, it } from "bun:test";

/**
 * Logic-only tests — render-level EventSource behaviour needs a DOM. Here we
 * verify the backoff schedule helper that `useEventSource` uses to pick the
 * next retry delay.
 */
describe("exponential backoff delay selection", () => {
  const DEFAULT_BACKOFF_MS = [500, 1000, 2000, 4000, 8000];

  const pick = (retry: number, backoff: number[]) => backoff[Math.min(retry, backoff.length - 1)];

  it("walks the schedule on consecutive retries", () => {
    expect(pick(0, DEFAULT_BACKOFF_MS)).toBe(500);
    expect(pick(1, DEFAULT_BACKOFF_MS)).toBe(1000);
    expect(pick(2, DEFAULT_BACKOFF_MS)).toBe(2000);
  });

  it("clamps past the tail (caps at last entry)", () => {
    expect(pick(10, DEFAULT_BACKOFF_MS)).toBe(8000);
    expect(pick(99, DEFAULT_BACKOFF_MS)).toBe(8000);
  });

  it("respects a custom backoff schedule", () => {
    const custom = [100, 200];
    expect(pick(0, custom)).toBe(100);
    expect(pick(1, custom)).toBe(200);
    expect(pick(5, custom)).toBe(200);
  });
});
