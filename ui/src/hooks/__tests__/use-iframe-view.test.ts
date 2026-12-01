/**
 * Logic-only tests for `use-iframe-view`. The hook's React lifecycle
 * (observers, load handler) is covered at integration level by the canvas
 * tests; here we verify the load-bearing pure rules:
 *   1. DEFAULT_ARTBOARD_HEIGHT + MIN_MEASURED_HEIGHT contract
 *   2. Stability guard (skip update when |Δh| ≤ 1px) — prevents RO feedback loops
 *   3. Error detection branch (title / JSON body / short 404 text)
 *
 * Render-level coverage (mounting a real iframe, triggering ResizeObserver)
 * would require happy-dom + renderHook — not part of the current test setup.
 */

import { describe, expect, it } from "bun:test";
import { DEFAULT_ARTBOARD_HEIGHT, MIN_MEASURED_HEIGHT } from "../use-iframe-view";

describe("use-iframe-view constants", () => {
  it("DEFAULT_ARTBOARD_HEIGHT is a positive integer", () => {
    expect(DEFAULT_ARTBOARD_HEIGHT).toBe(4000);
    expect(Number.isInteger(DEFAULT_ARTBOARD_HEIGHT)).toBe(true);
  });

  it("MIN_MEASURED_HEIGHT is below the default (prevents zero-collapse)", () => {
    expect(MIN_MEASURED_HEIGHT).toBe(200);
    expect(MIN_MEASURED_HEIGHT).toBeLessThan(DEFAULT_ARTBOARD_HEIGHT);
    expect(MIN_MEASURED_HEIGHT).toBeGreaterThan(0);
  });
});

describe("measure stability guard", () => {
  /**
   * Pure re-implementation of the height-update rule inside `measure()`:
   *   - h = max(scrollHeight, bodyScrollHeight, MIN_MEASURED_HEIGHT)
   *   - skip update when |h - lastHeight| ≤ 1  (ResizeObserver feedback guard)
   *   - return reported height (adds +28px device chrome in mobile mode)
   *
   * If this rule drifts, iframes regress to the feedback-loop bug (auto-size
   * iframe with vh content → unbounded growth). Mirrors `measure()` in the
   * hook so the same invariants stay testable without a DOM.
   */
  const computeNextHeight = (args: {
    docScrollHeight: number;
    bodyScrollHeight: number;
    lastHeight: number;
    isMobile: boolean;
  }): { next: number | null; reported: number | null } => {
    const h = Math.max(args.docScrollHeight, args.bodyScrollHeight, MIN_MEASURED_HEIGHT);
    if (Math.abs(h - args.lastHeight) <= 1) return { next: null, reported: null };
    return { next: h, reported: h + (args.isMobile ? 28 : 0) };
  };

  it("floors measured height at MIN_MEASURED_HEIGHT for short content", () => {
    const r = computeNextHeight({ docScrollHeight: 50, bodyScrollHeight: 40, lastHeight: 0, isMobile: false });
    expect(r.next).toBe(MIN_MEASURED_HEIGHT);
  });

  it("picks the larger of documentElement vs body scrollHeight", () => {
    const r = computeNextHeight({ docScrollHeight: 900, bodyScrollHeight: 1200, lastHeight: 0, isMobile: false });
    expect(r.next).toBe(1200);
  });

  it("skips update when new height within 1px of last (feedback-loop guard)", () => {
    const r = computeNextHeight({ docScrollHeight: 1000, bodyScrollHeight: 1000, lastHeight: 1000, isMobile: false });
    expect(r.next).toBeNull();
  });

  it("skips update when diff exactly 1px", () => {
    const r = computeNextHeight({ docScrollHeight: 1001, bodyScrollHeight: 1001, lastHeight: 1000, isMobile: false });
    expect(r.next).toBeNull();
  });

  it("commits update when diff > 1px", () => {
    const r = computeNextHeight({ docScrollHeight: 1002, bodyScrollHeight: 1002, lastHeight: 1000, isMobile: false });
    expect(r.next).toBe(1002);
    expect(r.reported).toBe(1002);
  });

  it("reports mobile height with +28px device chrome", () => {
    const r = computeNextHeight({ docScrollHeight: 2000, bodyScrollHeight: 2000, lastHeight: 0, isMobile: true });
    expect(r.next).toBe(2000);
    expect(r.reported).toBe(2028);
  });
});

describe("load-error detection", () => {
  /**
   * Mirrors the inline condition in `handleLoad` that flips `loadError`
   * to a human message when the iframe body is a server JSON error stub
   * or a "not found" placeholder. Kept in lockstep with the hook; any
   * drift is a real regression (a stub serves as a real artifact).
   */
  const isErrorContent = (title: string, bodyText: string): boolean => {
    const t = title.toLowerCase();
    if (t.includes("not found") || t.includes("error")) return true;
    if (/^\s*\{\s*"error"\s*:/.test(bodyText)) return true;
    if (bodyText.length < 200 && /not found|404/i.test(bodyText)) return true;
    return false;
  };

  it("detects 'Not Found' title", () => {
    expect(isErrorContent("Not Found", "")).toBe(true);
  });

  it("detects 'Error' in title (case-insensitive)", () => {
    expect(isErrorContent("Server Error", "")).toBe(true);
    expect(isErrorContent("ERROR", "")).toBe(true);
  });

  it("detects JSON error body", () => {
    expect(isErrorContent("Document", '{"error":"Not Found"}')).toBe(true);
    expect(isErrorContent("Document", '  { "error" : "boom" }')).toBe(true);
  });

  it("detects short 'not found'/'404' body", () => {
    expect(isErrorContent("Document", "404 not found")).toBe(true);
    expect(isErrorContent("Document", "Page not found")).toBe(true);
  });

  it("does NOT flag real landing-page content containing the word '404'", () => {
    const longBody = `${"Welcome to our site. ".repeat(20)}Our 404 page is friendly.`;
    expect(longBody.length).toBeGreaterThanOrEqual(200);
    expect(isErrorContent("My Landing Page", longBody)).toBe(false);
  });

  it("does NOT flag healthy content", () => {
    expect(isErrorContent("My Landing Page", "Hello world, welcome to our site")).toBe(false);
  });
});
