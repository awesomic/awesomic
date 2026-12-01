import { describe, expect, test } from "bun:test";
import {
  computeNextRunAt,
  parseRecurrence,
  RECURRENCE_MIN_INTERVAL_MINUTES,
  type Recurrence,
  validateRecurrence,
} from "../recurrence.ts";

/** Read the wall-clock components of an instant in a given IANA zone. */
function zoned(instant: Date, timeZone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      weekday: "short",
      hour12: false,
    })
      .formatToParts(instant)
      .map((p) => [p.type, p.value]),
  );
  const hour = parts.hour === "24" ? 0 : Number(parts.hour);
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour,
    minute: Number(parts.minute),
    weekday: parts.weekday as string,
  };
}

describe("computeNextRunAt — once", () => {
  test("returns the absolute instant when it is in the future", () => {
    const next = computeNextRunAt(
      { kind: "once", runAt: "2026-12-25T10:00:00Z" },
      new Date("2026-01-01T00:00:00Z"),
      "UTC",
    );
    expect(next?.toISOString()).toBe("2026-12-25T10:00:00.000Z");
  });
  test("returns null once the instant has passed", () => {
    const next = computeNextRunAt(
      { kind: "once", runAt: "2026-12-25T10:00:00Z" },
      new Date("2027-01-01T00:00:00Z"),
      "UTC",
    );
    expect(next).toBeNull();
  });
});

describe("computeNextRunAt — interval (timezone-agnostic)", () => {
  test("adds everyMinutes for a 15-minute cadence", () => {
    const next = computeNextRunAt(
      { kind: "interval", everyMinutes: 15 },
      new Date("2026-01-01T00:00:00Z"),
      "America/New_York",
    );
    expect(next?.toISOString()).toBe("2026-01-01T00:15:00.000Z");
  });
  test("a 2-hour cadence is 120 minutes regardless of zone", () => {
    const next = computeNextRunAt(
      { kind: "interval", everyMinutes: 120 },
      new Date("2026-01-01T00:00:00Z"),
      "Europe/Kyiv",
    );
    expect(next?.toISOString()).toBe("2026-01-01T02:00:00.000Z");
  });
});

describe("computeNextRunAt — daily (wall-clock, DST-aware)", () => {
  test("fires later today when the target time has not passed (NY winter)", () => {
    // 2026-01-15 08:00 ET == 13:00Z
    const next = computeNextRunAt(
      { kind: "daily", hour: 9, minute: 30 },
      new Date("2026-01-15T13:00:00Z"),
      "America/New_York",
    );
    const z = zoned(next!, "America/New_York");
    expect([z.day, z.hour, z.minute]).toEqual([15, 9, 30]);
  });
  test("rolls to tomorrow when the target time already passed", () => {
    // 2026-01-15 10:00 ET == 15:00Z, target 09:30 already gone
    const next = computeNextRunAt(
      { kind: "daily", hour: 9, minute: 30 },
      new Date("2026-01-15T15:00:00Z"),
      "America/New_York",
    );
    const z = zoned(next!, "America/New_York");
    expect([z.day, z.hour, z.minute]).toEqual([16, 9, 30]);
  });
  test("never returns an invalid Date across spring-forward (02:30 does not exist)", () => {
    // US DST 2026: Mar 8 02:00 -> 03:00. A daily @02:30 must still land on a real instant.
    const next = computeNextRunAt(
      { kind: "daily", hour: 2, minute: 30 },
      new Date("2026-03-08T06:00:00Z"),
      "America/New_York",
    );
    expect(Number.isFinite(next!.getTime())).toBe(true);
    expect(next!.getTime()).toBeGreaterThan(new Date("2026-03-08T06:00:00Z").getTime());
  });
  test("UTC daily matches naive math", () => {
    const next = computeNextRunAt({ kind: "daily", hour: 9, minute: 30 }, new Date("2026-06-10T08:00:00Z"), "UTC");
    expect(next?.toISOString()).toBe("2026-06-10T09:30:00.000Z");
  });
});

describe("computeNextRunAt — weekly", () => {
  test("from a Tuesday returns the coming Wednesday (Kyiv, Mon/Wed/Fri @18:00)", () => {
    // 2026-01-13 is a Tuesday; 14:00 Kyiv == 12:00Z
    const next = computeNextRunAt(
      { kind: "weekly", days: [1, 3, 5], hour: 18, minute: 0 },
      new Date("2026-01-13T12:00:00Z"),
      "Europe/Kyiv",
    );
    const z = zoned(next!, "Europe/Kyiv");
    expect([z.weekday, z.day, z.hour]).toEqual(["Wed", 14, 18]);
  });
  test("from Friday after the time wraps to the next Monday", () => {
    // 2026-01-16 is Friday; 19:00 Kyiv == 17:00Z, past the 18:00 slot
    const next = computeNextRunAt(
      { kind: "weekly", days: [1, 3, 5], hour: 18, minute: 0 },
      new Date("2026-01-16T17:00:00Z"),
      "Europe/Kyiv",
    );
    const z = zoned(next!, "Europe/Kyiv");
    expect([z.weekday, z.day, z.hour]).toEqual(["Mon", 19, 18]);
  });
});

describe("computeNextRunAt — monthly", () => {
  test("clamps day 31 to the last day of a 30-day month", () => {
    const next = computeNextRunAt(
      { kind: "monthly", day: 31, hour: 0, minute: 0 },
      new Date("2026-04-15T00:00:00Z"),
      "UTC",
    );
    const z = zoned(next!, "UTC");
    expect([z.month, z.day]).toEqual([4, 30]);
  });
  test("rolls to next month when the day already passed", () => {
    const next = computeNextRunAt(
      { kind: "monthly", day: 15, hour: 0, minute: 0 },
      new Date("2026-04-20T00:00:00Z"),
      "UTC",
    );
    const z = zoned(next!, "UTC");
    expect([z.month, z.day]).toEqual([5, 15]);
  });
});

describe("validateRecurrence / parseRecurrence", () => {
  test("accepts a well-formed recurrence and returns it typed", () => {
    const r: Recurrence = { kind: "daily", hour: 9, minute: 0 };
    expect(validateRecurrence(r, "America/New_York")).toEqual(r);
  });
  test("rejects an interval below the minimum", () => {
    expect(() => validateRecurrence({ kind: "interval", everyMinutes: 1 }, "UTC")).toThrow();
    expect(RECURRENCE_MIN_INTERVAL_MINUTES).toBe(15);
  });
  test("rejects an invalid IANA timezone", () => {
    expect(() => validateRecurrence({ kind: "daily", hour: 9, minute: 0 }, "Mars/Phobos")).toThrow();
  });
  test("rejects unknown kinds and malformed shapes", () => {
    expect(() => parseRecurrence({ kind: "yearly" })).toThrow();
    expect(() => parseRecurrence({ kind: "weekly", days: [], hour: 9, minute: 0 })).toThrow();
    expect(() => parseRecurrence({ kind: "daily", hour: 25, minute: 0 })).toThrow();
    expect(() => parseRecurrence({ kind: "weekly", days: [7], hour: 9, minute: 0 })).toThrow();
    expect(() => parseRecurrence(null)).toThrow();
  });
});

describe("cron recurrence", () => {
  test("weekdays at 09:00 in Kyiv skips the weekend and lands on Monday 09:00 local", () => {
    // Friday 2026-10-09 10:00 Kyiv (07:00Z) → next is Monday 2026-10-12 09:00 Kyiv.
    const next = computeNextRunAt(
      { kind: "cron", expression: "0 9 * * 1-5" },
      new Date("2026-10-09T07:00:00Z"),
      "Europe/Kyiv",
    );
    expect(next?.toISOString()).toBe("2026-10-12T06:00:00.000Z");
    expect(zoned(next as Date, "Europe/Kyiv")).toMatchObject({ weekday: "Mon", hour: 9, minute: 0 });
  });

  test("returns the first match strictly after the instant", () => {
    const at = new Date("2026-10-12T06:00:00Z"); // exactly Monday 09:00 Kyiv
    const next = computeNextRunAt({ kind: "cron", expression: "0 9 * * 1-5" }, at, "Europe/Kyiv");
    expect(next?.toISOString()).toBe("2026-10-13T06:00:00.000Z");
  });

  test("steps, lists, ranges, and names", () => {
    const from = new Date("2026-01-01T00:07:00Z");
    expect(computeNextRunAt({ kind: "cron", expression: "*/30 * * * *" }, from, "UTC")?.toISOString()).toBe(
      "2026-01-01T00:30:00.000Z",
    );
    expect(computeNextRunAt({ kind: "cron", expression: "15,45 8-10 * * *" }, from, "UTC")?.toISOString()).toBe(
      "2026-01-01T08:15:00.000Z",
    );
    // 2026-01-01 is a Thursday; next Monday is 2026-01-05.
    expect(computeNextRunAt({ kind: "cron", expression: "0 12 * JAN MON" }, from, "UTC")?.toISOString()).toBe(
      "2026-01-05T12:00:00.000Z",
    );
    expect(computeNextRunAt({ kind: "cron", expression: "0 0 1 */3 *" }, from, "UTC")?.toISOString()).toBe(
      "2026-04-01T00:00:00.000Z",
    );
  });

  test("day-of-month and day-of-week restricted together match either one (standard cron)", () => {
    // The 15th, or any Sunday. From Thu 2026-01-01 the first Sunday (Jan 4) comes first.
    const next = computeNextRunAt({ kind: "cron", expression: "0 6 15 * 0" }, new Date("2026-01-01T00:00:00Z"), "UTC");
    expect(next?.toISOString()).toBe("2026-01-04T06:00:00.000Z");
  });

  test("day 7 is Sunday, and February 29 waits for a leap year", () => {
    const from = new Date("2026-03-01T00:00:00Z");
    expect(computeNextRunAt({ kind: "cron", expression: "0 0 * * 7" }, from, "UTC")?.toISOString()).toBe(
      "2026-03-08T00:00:00.000Z",
    );
    expect(computeNextRunAt({ kind: "cron", expression: "0 0 29 2 *" }, from, "UTC")?.toISOString()).toBe(
      "2028-02-29T00:00:00.000Z",
    );
  });

  test("February 29 survives a skipped century leap year (2096 → 2104)", () => {
    const afterLast = new Date("2096-03-01T00:00:00Z");
    expect(computeNextRunAt({ kind: "cron", expression: "0 0 29 2 *" }, afterLast, "UTC")?.toISOString()).toBe(
      "2104-02-29T00:00:00.000Z",
    );
  });

  test("macros expand to their five-field form", () => {
    expect(parseRecurrence({ kind: "cron", expression: "@daily" })).toEqual({ kind: "cron", expression: "0 0 * * *" });
    expect(parseRecurrence({ kind: "cron", expression: "  @weekly " })).toEqual({
      kind: "cron",
      expression: "0 0 * * 0",
    });
  });

  test("whitespace is normalized and the expression is kept as written otherwise", () => {
    expect(parseRecurrence({ kind: "cron", expression: " 0  9 *\t* MON-FRI " })).toEqual({
      kind: "cron",
      expression: "0 9 * * MON-FRI",
    });
  });

  test.each([
    ["", "cron.expression"],
    ["0 9 * *", "five fields"],
    ["60 9 * * *", "minute"],
    ["0 24 * * *", "hour"],
    ["0 9 0 * *", "day-of-month"],
    ["0 9 * 13 *", "month"],
    ["0 9 * * 8", "day-of-week"],
    ["0 9 * * MON-", "day-of-week"],
    ["*/0 * * * *", "minute"],
    ["0 9 31 2 *", "never matches"],
    ["@reboot", "macro"],
  ])("rejects %p", (expression, message) => {
    expect(() => parseRecurrence({ kind: "cron", expression })).toThrow(message);
  });

  test(`a cron that can fire more often than every ${RECURRENCE_MIN_INTERVAL_MINUTES} minutes is refused`, () => {
    expect(() => validateRecurrence({ kind: "cron", expression: "* * * * *" }, "UTC")).toThrow(
      `at least ${RECURRENCE_MIN_INTERVAL_MINUTES} minutes`,
    );
    expect(() => validateRecurrence({ kind: "cron", expression: "*/5 9 * * *" }, "UTC")).toThrow("at least");
    // 23:50 then 00:00 the next day is a 10-minute gap.
    expect(() => validateRecurrence({ kind: "cron", expression: "0,50 0,23 * * *" }, "UTC")).toThrow("at least");
    expect(validateRecurrence({ kind: "cron", expression: "*/15 * * * *" }, "UTC")).toEqual({
      kind: "cron",
      expression: "*/15 * * * *",
    });
  });

  test("DST spring-forward: a 02:30 local slot that does not exist still yields a finite later instant", () => {
    // Europe/Kyiv springs forward on 2026-03-29 (03:00 → 04:00).
    const next = computeNextRunAt(
      { kind: "cron", expression: "30 3 * * *" },
      new Date("2026-03-28T23:00:00Z"),
      "Europe/Kyiv",
    );
    expect(next).not.toBeNull();
    expect((next as Date).getTime()).toBeGreaterThan(new Date("2026-03-28T23:00:00Z").getTime());
  });
});
