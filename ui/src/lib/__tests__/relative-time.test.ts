import { describe, expect, test } from "bun:test";
import { relativeTimeCompact } from "../relative-time";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** An ISO string for a timestamp `ago` milliseconds before now. */
function ago(ms: number): string {
  return new Date(Date.now() - ms).toISOString();
}

describe("relativeTimeCompact", () => {
  test("floors within a unit instead of overflowing it", () => {
    // Just under an hour must read "59m", never "60m".
    expect(relativeTimeCompact(ago(59 * MINUTE + 40_000))).toBe("59m");
    // Just under a day must read "23h", never "24h".
    expect(relativeTimeCompact(ago(23 * HOUR + 40 * MINUTE))).toBe("23h");
    // Just under a minute is "now".
    expect(relativeTimeCompact(ago(59_000))).toBe("now");
  });

  test("rolls to the next unit exactly at its boundary", () => {
    expect(relativeTimeCompact(ago(HOUR))).toBe("1h");
    expect(relativeTimeCompact(ago(DAY))).toBe("1d");
    expect(relativeTimeCompact(ago(5 * MINUTE))).toBe("5m");
  });

  test("returns empty string for an unparseable timestamp", () => {
    expect(relativeTimeCompact("not-a-date")).toBe("");
  });
});
