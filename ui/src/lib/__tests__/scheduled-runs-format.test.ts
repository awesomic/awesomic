import { describe, expect, it } from "bun:test";
import { formatLocalClock } from "../local-time";
import {
  formatExecutionCost,
  formatExecutionLog,
  formatExecutionModel,
  formatExecutionRouteDetail,
  formatExecutionTokens,
  formatModelEffort,
  formatNextRun,
  formatRunAge,
  formatScheduleDay,
  formatScheduleMoment,
  type Recurrence,
  recurrenceToHuman,
} from "../scheduled-runs-format";

describe("recurrenceToHuman", () => {
  it("renders a once schedule with the run date", () => {
    const recurrence: Recurrence = { kind: "once", runAt: "2026-06-01T09:00:00Z" };
    expect(recurrenceToHuman(recurrence)).toMatch(/^Once on /);
  });

  it("renders interval in hours when divisible by 60", () => {
    expect(recurrenceToHuman({ kind: "interval", everyMinutes: 120 })).toBe("Every 2 hours");
  });

  it("renders interval as a single hour", () => {
    expect(recurrenceToHuman({ kind: "interval", everyMinutes: 60 })).toBe("Every hour");
  });

  it("renders interval in minutes when not a whole hour", () => {
    expect(recurrenceToHuman({ kind: "interval", everyMinutes: 30 })).toBe("Every 30 minutes");
  });

  it("renders interval as a single minute", () => {
    expect(recurrenceToHuman({ kind: "interval", everyMinutes: 1 })).toBe("Every minute");
  });

  it("renders daily with zero-padded time", () => {
    expect(recurrenceToHuman({ kind: "daily", hour: 9, minute: 0 })).toBe("Every day at 09:00");
  });

  it("collapses Mon-Fri into Weekdays", () => {
    expect(recurrenceToHuman({ kind: "weekly", days: [1, 2, 3, 4, 5], hour: 9, minute: 0 })).toBe("Weekdays at 09:00");
  });

  it("collapses Sat-Sun into Weekends", () => {
    expect(recurrenceToHuman({ kind: "weekly", days: [0, 6], hour: 18, minute: 30 })).toBe("Weekends at 18:30");
  });

  it("renders an explicit list of weekdays in week order", () => {
    expect(recurrenceToHuman({ kind: "weekly", days: [5, 1, 3], hour: 18, minute: 0 })).toBe("Mon, Wed, Fri at 18:00");
  });

  it("renders every day when all 7 weekdays are selected", () => {
    expect(recurrenceToHuman({ kind: "weekly", days: [0, 1, 2, 3, 4, 5, 6], hour: 8, minute: 5 })).toBe(
      "Every day at 08:05",
    );
  });

  it("renders monthly on a given day", () => {
    expect(recurrenceToHuman({ kind: "monthly", day: 1, hour: 8, minute: 0 })).toBe("Monthly on day 1 at 08:00");
  });

  it("renders a cron schedule with its expression", () => {
    expect(recurrenceToHuman({ kind: "cron", expression: "0 9 * * 1-5" })).toBe("Cron: 0 9 * * 1-5");
  });

  it("falls back to a dash for an empty weekly selection", () => {
    expect(recurrenceToHuman({ kind: "weekly", days: [], hour: 9, minute: 0 })).toBe("—");
  });
});

describe("formatNextRun", () => {
  it("returns a dash for null", () => {
    expect(formatNextRun(null)).toBe("—");
  });

  it("returns a dash for an unparseable string", () => {
    expect(formatNextRun("not-a-date")).toBe("—");
  });

  it("renders a localized date-time for a valid ISO string", () => {
    const out = formatNextRun("2026-06-01T09:00:00Z");
    expect(out).not.toBe("—");
    expect(out.length).toBeGreaterThan(0);
  });
});

// Local-time fixtures, so "same day" holds in whatever zone the suite runs in.
const NOON = new Date(2026, 5, 1, 12, 0);
const SAME_DAY = new Date(2026, 5, 1, 9, 30);
const DAY_BEFORE = new Date(2026, 4, 31, 17, 30);
const dayLabel = (date: Date) => date.toLocaleDateString(undefined, { month: "short", day: "numeric" });

describe("formatScheduleMoment", () => {
  it("returns a dash for null and unparseable input", () => {
    expect(formatScheduleMoment(null, NOON)).toBe("—");
    expect(formatScheduleMoment("not-a-date", NOON)).toBe("—");
  });

  it("shows only the clock on the same local day", () => {
    expect(formatScheduleMoment(SAME_DAY.toISOString(), NOON)).toBe(formatLocalClock(SAME_DAY));
  });

  it("adds the day on another local day", () => {
    expect(formatScheduleMoment(DAY_BEFORE.toISOString(), NOON)).toBe(
      `${dayLabel(DAY_BEFORE)}, ${formatLocalClock(DAY_BEFORE)}`,
    );
  });
});

describe("formatScheduleDay", () => {
  it("returns a dash for null and unparseable input", () => {
    expect(formatScheduleDay(null, NOON)).toBe("—");
    expect(formatScheduleDay("not-a-date", NOON)).toBe("—");
  });

  it("shows the clock on the same local day and only the day otherwise", () => {
    expect(formatScheduleDay(SAME_DAY.toISOString(), NOON)).toBe(formatLocalClock(SAME_DAY));
    expect(formatScheduleDay(DAY_BEFORE.toISOString(), NOON)).toBe(dayLabel(DAY_BEFORE));
  });
});

describe("formatRunAge", () => {
  const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();

  it("says how long ago a run fired within the last week", () => {
    expect(formatRunAge(hoursAgo(2))).toBe("2h ago");
    expect(formatRunAge(hoursAgo(6 * 24 + 1))).toBe("6d ago");
  });

  it("is null from a week on, where the date beside it already says when", () => {
    expect(formatRunAge(hoursAgo(7 * 24))).toBeNull();
    expect(formatRunAge(hoursAgo(30 * 24))).toBeNull();
  });

  it("is null for an unparseable time", () => {
    expect(formatRunAge("not-a-date")).toBeNull();
  });
});

describe("formatExecutionTokens", () => {
  it("abbreviates large token counts", () => {
    expect(formatExecutionTokens({ inputTokens: 1200, outputTokens: 567 })).toBe("1.2k in · 567 out");
  });

  it("renders million-scale token abbreviation", () => {
    expect(formatExecutionTokens({ inputTokens: 2_500_000, outputTokens: 0 })).toBe("2.5M in · 0 out");
  });
});

describe("formatExecutionCost", () => {
  it("formats a finished run's cost in USD", () => {
    expect(formatExecutionCost({ status: "succeeded", costUsd: 0.0421 })).toBe("$0.0421");
    expect(formatExecutionCost({ status: "failed", costUsd: 0 })).toBe("$0.0000");
  });

  it("shows no number yet for a run that has not finished", () => {
    for (const status of ["pending", "enqueued", "running"]) {
      expect(formatExecutionCost({ status, costUsd: 0 })).toBe("—");
    }
  });

  it("fails closed for a status it does not know", () => {
    expect(formatExecutionCost({ status: "paused_by_future_feature", costUsd: 1 })).toBe("—");
  });

  it("does not present reconciled Cursor spend as a misleading zero-dollar cost", () => {
    expect(formatExecutionCost({ status: "succeeded", costUsd: 0, costAttribution: "globally_reconciled" })).toBe(
      "Not attributable",
    );
  });
});

describe("formatExecutionModel", () => {
  it("shows the model the run actually used when routing changed it", () => {
    expect(formatExecutionModel({ model: "claude-opus-5[1m]", effectiveModel: "claude-opus-5" })).toBe("claude-opus-5");
  });

  it("falls back to the selected model, then to a placeholder", () => {
    expect(formatExecutionModel({ model: "gpt-6.1-terra" })).toBe("gpt-6.1-terra");
    expect(formatExecutionModel({ model: "  " })).toBe("Unknown model");
  });
});

describe("formatExecutionRouteDetail", () => {
  it("shows the effort and the provider that served the run", () => {
    expect(formatExecutionRouteDetail({ reasoningEffort: "high", effectiveProvider: "cursor" })).toBe(
      "high · via cursor",
    );
  });

  it("drops what is unknown", () => {
    expect(formatExecutionRouteDetail({ reasoningEffort: "low" })).toBe("low");
    expect(formatExecutionRouteDetail({})).toBe("");
  });
});

describe("formatModelEffort", () => {
  it("renders model plus reasoning effort", () => {
    expect(formatModelEffort({ model: "gpt-5.5", reasoningEffort: "xhigh" })).toBe("gpt-5.5 · xhigh");
  });

  it("includes the model used at the top of execution logs", () => {
    expect(
      formatExecutionLog(
        { model: "claude-opus-4-8", reasoningEffort: "high", error: null },
        { prompt: "Summarize", model: "claude-opus-4-8[1m]", reasoningEffort: "high" },
      ),
    ).toContain("Model: claude-opus-4-8 · high");
  });
});
