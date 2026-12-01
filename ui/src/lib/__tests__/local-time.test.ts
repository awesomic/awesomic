import { describe, expect, test } from "bun:test";
import { formatLocalClock } from "../local-time";

describe("formatLocalClock", () => {
  test("formats an ISO timestamp in the supplied timezone", () => {
    expect(
      formatLocalClock("2026-06-03T18:20:05.000Z", {
        locale: "en-US",
        timeZone: "America/Los_Angeles",
      }),
    ).toBe("11:20 AM");
  });

  test("returns an empty label for malformed timestamps", () => {
    expect(formatLocalClock("not-a-date", { locale: "en-US", timeZone: "America/Los_Angeles" })).toBe("");
  });

  test("keeps each locale/timeZone pair on its own formatter", () => {
    // The chat timeline formats every envelope on every frame, so the formatter
    // is cached — the cache must still key on locale AND timeZone.
    expect(formatLocalClock("2026-06-03T18:20:05.000Z", { locale: "en-US", timeZone: "America/Los_Angeles" })).toBe(
      "11:20 AM",
    );
    expect(formatLocalClock("2026-06-03T18:20:05.000Z", { locale: "en-US", timeZone: "Europe/Kyiv" })).toBe("9:20 PM");
    expect(formatLocalClock("2026-06-03T18:20:05.000Z", { locale: "en-US", timeZone: "America/Los_Angeles" })).toBe(
      "11:20 AM",
    );
  });

  test("reuses the formatter instead of rebuilding it per call", () => {
    // Guards the fix directly: rebuilding Intl.DateTimeFormat per envelope cost
    // ~50ms per pass over a 3k-envelope transcript and froze the chat.
    let constructed = 0;
    const RealDateTimeFormat = Intl.DateTimeFormat;
    // @ts-expect-error -- test double counts construction
    Intl.DateTimeFormat = function CountingDateTimeFormat(...args: unknown[]) {
      constructed += 1;
      // @ts-expect-error -- forwarding to the real constructor
      return new RealDateTimeFormat(...args);
    };
    try {
      for (let index = 0; index < 50; index += 1) {
        formatLocalClock("2026-06-03T18:20:05.000Z", { locale: "en-GB", timeZone: "Europe/Lisbon" });
      }
    } finally {
      Intl.DateTimeFormat = RealDateTimeFormat;
    }
    expect(constructed).toBeLessThanOrEqual(1);
  });

  test("follows a device time zone change without a reload", () => {
    const originalTz = process.env.TZ;
    try {
      process.env.TZ = "America/Los_Angeles";
      expect(formatLocalClock("2026-06-03T18:20:05.000Z", { locale: "en-US" })).toBe("11:20 AM");
      process.env.TZ = "Europe/Kyiv";
      expect(formatLocalClock("2026-06-03T18:20:05.000Z", { locale: "en-US" })).toBe("9:20 PM");
    } finally {
      if (originalTz === undefined) delete process.env.TZ;
      else process.env.TZ = originalTz;
    }
  });
});
