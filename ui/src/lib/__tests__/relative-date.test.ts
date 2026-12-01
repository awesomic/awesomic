import { describe, expect, test } from "bun:test";
import { formatRelativeDate } from "../relative-date";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** An ISO string for a timestamp `ago` milliseconds before now. */
function ago(ms: number): string {
  return new Date(Date.now() - ms).toISOString();
}

describe("formatRelativeDate", () => {
  test("floors within a unit instead of overflowing it", () => {
    expect(formatRelativeDate(ago(59 * MINUTE + 40_000))).toBe("59m ago");
    expect(formatRelativeDate(ago(23 * HOUR + 40 * MINUTE))).toBe("23h ago");
    // Still inside the "< 7 days" branch: must read "6d ago", never "7d ago".
    expect(formatRelativeDate(ago(6 * DAY + 16 * HOUR))).toBe("6d ago");
  });

  test("rolls to the next unit exactly at its boundary", () => {
    expect(formatRelativeDate(ago(HOUR))).toBe("1h ago");
    expect(formatRelativeDate(ago(DAY))).toBe("1d ago");
  });

  test("falls back to a calendar date past a week", () => {
    const label = formatRelativeDate(ago(8 * DAY));
    expect(label).not.toMatch(/ago$/);
    expect(label.length).toBeGreaterThan(0);
  });

  test("returns empty string for an unparseable timestamp", () => {
    expect(formatRelativeDate("not-a-date")).toBe("");
  });
});
