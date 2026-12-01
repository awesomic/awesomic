import { describe, expect, it } from "bun:test";
import {
  computePresetRange,
  defaultDateRange,
  isInvalidDateRange,
  PRESET_LABELS,
  type PresetKey,
  toDateStr,
} from "../date-range";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

describe("toDateStr", () => {
  it("formats a Date by its LOCAL calendar components, not its UTC instant", () => {
    // Built from local components, so this asserts the same calendar day in every host
    // timezone. The old toISOString()-based impl rolled this back a day in any UTC+ zone
    // (e.g. midday-local in Kiritimati/Sydney serialized to the previous UTC date) — the
    // ±1-day window shift bug. Run under the TZ matrix in verification to exercise that.
    expect(toDateStr(new Date(2026, 5, 1, 12, 0, 0))).toBe("2026-06-01");
  });

  it("does not roll a late-evening local time back to the previous day", () => {
    // 23:30 local on the 1st: the old UTC serialization read the 2nd (UTC-) or stayed on
    // the 1st (UTC+); the local-component impl always reports the wall-clock day.
    expect(toDateStr(new Date(2026, 5, 1, 23, 30, 0))).toBe("2026-06-01");
  });
});

describe("PRESET_LABELS", () => {
  it("has a label for every preset key", () => {
    const keys: PresetKey[] = ["7d", "30d", "this_month", "last_month", "all_time"];
    for (const key of keys) {
      expect(PRESET_LABELS[key]).toBeTruthy();
    }
    expect(Object.keys(PRESET_LABELS)).toHaveLength(5);
  });
});

describe("computePresetRange", () => {
  it("all_time returns an empty (no-window) range", () => {
    expect(computePresetRange("all_time")).toEqual({ from: "", to: "" });
  });

  it("this_month starts on the first of the current month", () => {
    const { from, to } = computePresetRange("this_month");
    expect(from).toMatch(ISO_DATE);
    expect(from.slice(8, 10)).toBe("01");
    expect(to).toMatch(ISO_DATE);
    expect(from <= to).toBe(true);
  });

  it("last_month spans the previous calendar month start..end", () => {
    const { from, to } = computePresetRange("last_month");
    expect(from).toMatch(ISO_DATE);
    expect(to).toMatch(ISO_DATE);
    expect(from.slice(8, 10)).toBe("01");
    // end is the last day of the prior month, which is strictly after its first day
    expect(from < to).toBe(true);
    expect(from.slice(0, 7)).toBe(to.slice(0, 7));
  });

  it("7d and 30d return ordered ISO ranges ending today", () => {
    for (const key of ["7d", "30d"] as PresetKey[]) {
      const { from, to } = computePresetRange(key);
      expect(from).toMatch(ISO_DATE);
      expect(to).toMatch(ISO_DATE);
      expect(from < to).toBe(true);
    }
  });
});

describe("defaultDateRange", () => {
  it("is exactly the 30d preset (single source of truth)", () => {
    expect(defaultDateRange()).toEqual(computePresetRange("30d"));
  });
});

describe("isInvalidDateRange", () => {
  it("flags only a fully-specified inverted range", () => {
    expect(isInvalidDateRange("2026-05-31", "2026-05-01")).toBe(true);
    expect(isInvalidDateRange("2026-05-01", "2026-05-31")).toBe(false);
    expect(isInvalidDateRange("2026-05-01", "2026-05-01")).toBe(false);
    // A half-open or empty range is not "invalid" — it just means no/partial window.
    expect(isInvalidDateRange("", "2026-05-01")).toBe(false);
    expect(isInvalidDateRange("2026-05-01", "")).toBe(false);
    expect(isInvalidDateRange("", "")).toBe(false);
  });
});
