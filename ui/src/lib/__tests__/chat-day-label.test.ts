import { describe, expect, test } from "bun:test";
import { chatDayLabel, dayBreaks } from "../chat-day-label";

describe("chatDayLabel", () => {
  const now = new Date(2026, 9, 6, 12, 0);

  test("names today and yesterday by local day, not by 24 hours", () => {
    expect(chatDayLabel(new Date(2026, 9, 6, 0, 5).toISOString(), now)).toBe("Today");
    expect(chatDayLabel(new Date(2026, 9, 5, 23, 55).toISOString(), now)).toBe("Yesterday");
  });

  test("falls back to a short date for older days", () => {
    const value = new Date(2026, 9, 1, 9, 0);
    expect(chatDayLabel(value.toISOString(), now)).toBe(
      value.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" }),
    );
  });
});

describe("dayBreaks", () => {
  const now = new Date(2026, 9, 6, 12, 0);
  const iso = (d: number, h: number) => new Date(2026, 9, d, h, 0).toISOString();

  test("labels the first row and each later change of local day", () => {
    const rows = [iso(5, 9), iso(5, 18), iso(6, 8), iso(6, 9)];
    expect(dayBreaks(rows, (row) => row, undefined, now)).toEqual(["Yesterday", null, "Today", null]);
  });

  test("a row on the same day as the list above gets no divider", () => {
    expect(dayBreaks([iso(6, 10)], (row) => row, iso(6, 9), now)).toEqual([null]);
    expect(dayBreaks([iso(6, 10)], (row) => row, iso(5, 9), now)).toEqual(["Today"]);
  });

  test("accepts epoch ms and skips rows without a usable time", () => {
    const rows = [0, Date.parse(iso(6, 9)), Number.NaN];
    expect(dayBreaks(rows, (row) => row, undefined, now)).toEqual([null, "Today", null]);
  });
});
