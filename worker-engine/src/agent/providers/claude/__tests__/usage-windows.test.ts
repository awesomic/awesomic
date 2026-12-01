import { describe, expect, test } from "bun:test";
import { parseClaudeUsageWindows } from "../usage-windows.ts";

const FIVE_HOUR_RESET = 1_800_000_000;
const WEEKLY_RESET = 1_800_400_000;

describe("parseClaudeUsageWindows", () => {
  test("reads both unified windows as integer percent, wire minutes and unix-seconds resets", () => {
    expect(
      parseClaudeUsageWindows({
        status: "allowed",
        unifiedWindows: {
          five_hour: { utilization: 0.234, resetsAt: FIVE_HOUR_RESET },
          seven_day: { utilization: 0.41, resetsAt: WEEKLY_RESET },
          seven_day_overage_included: { utilization: 0.9, resetsAt: WEEKLY_RESET },
        },
      }),
    ).toEqual({
      primary: { used_percent: 23, window_duration_mins: 300, resets_at: FIVE_HOUR_RESET },
      secondary: { used_percent: 41, window_duration_mins: 10_080, resets_at: WEEKLY_RESET },
    });
  });

  test("clamps over-limit utilization to 100 percent", () => {
    expect(
      parseClaudeUsageWindows({
        status: "rejected",
        unifiedWindows: { five_hour: { utilization: 1.37, resetsAt: FIVE_HOUR_RESET } },
      }),
    ).toEqual({ primary: { used_percent: 100, window_duration_mins: 300, resets_at: FIVE_HOUR_RESET } });
  });

  test("falls back to the top-level window named by rateLimitType when unifiedWindows is absent", () => {
    expect(
      parseClaudeUsageWindows({
        status: "allowed_warning",
        rateLimitType: "seven_day",
        utilization: 0.8,
        resetsAt: WEEKLY_RESET,
      }),
    ).toEqual({ secondary: { used_percent: 80, window_duration_mins: 10_080, resets_at: WEEKLY_RESET } });
    expect(
      parseClaudeUsageWindows({
        status: "allowed",
        rateLimitType: "five_hour",
        utilization: 0,
        resetsAt: FIVE_HOUR_RESET,
      }),
    ).toEqual({ primary: { used_percent: 0, window_duration_mins: 300, resets_at: FIVE_HOUR_RESET } });
  });

  test("a unified window wins over the top-level report of the same window", () => {
    expect(
      parseClaudeUsageWindows({
        status: "allowed",
        rateLimitType: "five_hour",
        utilization: 0.1,
        resetsAt: FIVE_HOUR_RESET,
        unifiedWindows: { five_hour: { utilization: 0.5, resetsAt: FIVE_HOUR_RESET } },
      }),
    ).toEqual({ primary: { used_percent: 50, window_duration_mins: 300, resets_at: FIVE_HOUR_RESET } });
  });

  test("ignores windows outside the 5-hour and weekly pair and drops garbage", () => {
    expect(
      parseClaudeUsageWindows({
        status: "allowed",
        rateLimitType: "seven_day_opus",
        utilization: 0.5,
        resetsAt: WEEKLY_RESET,
      }),
    ).toEqual({});
    for (const garbage of [
      null,
      undefined,
      "five_hour",
      [],
      { status: "allowed" },
      { unifiedWindows: "x" },
      { unifiedWindows: { five_hour: { utilization: -0.1, resetsAt: FIVE_HOUR_RESET } } },
      { unifiedWindows: { five_hour: { utilization: Number.NaN, resetsAt: FIVE_HOUR_RESET } } },
      { unifiedWindows: { five_hour: { utilization: "0.4", resetsAt: FIVE_HOUR_RESET } } },
      { unifiedWindows: { five_hour: { utilization: 0.4, resetsAt: FIVE_HOUR_RESET * 1_000 } } },
      { unifiedWindows: { five_hour: { utilization: 0.4, resetsAt: 1.5 } } },
      { unifiedWindows: { seven_day: { utilization: 0.4 } } },
      { rateLimitType: "five_hour", utilization: 0.4 },
    ]) {
      expect(parseClaudeUsageWindows(garbage)).toEqual({});
    }
  });
});
