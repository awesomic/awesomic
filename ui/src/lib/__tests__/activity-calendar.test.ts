import { describe, expect, test } from "bun:test";
import {
  ACTIVITY_COMPACT_MAX_WEEKS,
  ACTIVITY_COMPACT_MIN_WEEKS,
  ACTIVITY_FULL_YEAR_WEEKS,
  activityCalendarWeeks,
  buildActivityCalendar,
  type CalendarCell,
  currentStreakDays,
  hasAgentActivity,
  longestStreakDays,
  relativeActivityLevels,
} from "../activity-calendar";

const findCell = (weeks: CalendarCell[][], date: string): CalendarCell | undefined =>
  weeks.flat().find((c) => c.date === date);

describe("relativeActivityLevels", () => {
  test("ranks days against the user's own active days, busiest quarter on top, zero stays empty", () => {
    // Eight active days from 1 minute to 8 hours, plus empty days.
    const minutes = [0, 1, 5, 20, 40, 60, 120, 240, 480, 0];
    expect(relativeActivityLevels(minutes.map((m) => m * 60))).toEqual([0, 1, 1, 2, 2, 3, 3, 4, 4, 0]);
  });

  test("a light user's busiest day is as bright as a heavy user's", () => {
    // Under the old fixed scale both of these days were the faintest level.
    expect(relativeActivityLevels([60, 600])).toEqual([2, 4]);
  });

  test("a heavy user's days no longer all saturate the top level", () => {
    // Under the old fixed scale (top level from 3 hours) every one of these was level 4.
    const hours = [4, 6, 9, 14];
    expect(relativeActivityLevels(hours.map((h) => h * 3600))).toEqual([1, 2, 3, 4]);
  });

  test("equal days look equal, a single day is the top level, nothing at all stays empty", () => {
    expect(relativeActivityLevels([300, 300, 300])).toEqual([4, 4, 4]);
    expect(relativeActivityLevels([0, 42, 0])).toEqual([0, 4, 0]);
    expect(relativeActivityLevels([0, 0])).toEqual([0, 0]);
    expect(relativeActivityLevels([])).toEqual([]);
  });
});

describe("buildActivityCalendar", () => {
  const today = new Date("2026-05-31T12:00:00Z"); // a Sunday

  test("produces `weeks` columns of 7 days each", () => {
    const cal = buildActivityCalendar([], today, 53);
    expect(cal.weeks).toHaveLength(53);
    for (const col of cal.weeks) expect(col).toHaveLength(7);
  });

  test("places agent time on the right calendar day with correct level", () => {
    const cal = buildActivityCalendar(
      [
        { date: "2026-05-30", seconds: 7_200 },
        { date: "2026-05-25", seconds: 60 },
      ],
      today,
      53,
    );
    expect(findCell(cal.weeks, "2026-05-30")?.seconds).toBe(7_200);
    // Relative to the user's own two active days: the busier one is the top level.
    expect(findCell(cal.weeks, "2026-05-30")?.level).toBe(4);
    expect(findCell(cal.weeks, "2026-05-25")?.level).toBe(2);
    expect(cal.totalInRange).toBe(7_260);
    expect(cal.activeDays).toBe(2);
    expect(cal.bestDay?.date).toBe("2026-05-30");
  });

  test("levels are relative to the days shown, so a heavy day outside the range cannot flatten them", () => {
    const cal = buildActivityCalendar(
      [
        { date: "2025-01-01", seconds: 30 * 3_600 }, // long before the four weeks shown
        { date: "2026-05-29", seconds: 60 },
        { date: "2026-05-30", seconds: 600 },
      ],
      today,
      4,
    );
    expect(findCell(cal.weeks, "2026-05-30")?.level).toBe(4);
    expect(findCell(cal.weeks, "2026-05-29")?.level).toBe(2);
  });

  test("reports the most agents at once in the range", () => {
    const cal = buildActivityCalendar(
      [
        { date: "2026-05-10", seconds: 600, peakAgents: 5 },
        { date: "2026-05-20", seconds: 600, peakAgents: 5 }, // a tie: the earlier day keeps it
        { date: "2026-05-25", seconds: 600, peakAgents: 2 },
        { date: "2026-05-30", seconds: 600, peakAgents: 3 },
        { date: "2026-06-02", seconds: 600, peakAgents: 9 }, // after today: ignored
      ],
      today,
      53,
    );
    expect(cal.peakAgents).toBe(5);
    expect(cal.peakDay).toBe("2026-05-10");
    // Days without a peak (an older payload) read as none.
    expect(buildActivityCalendar([{ date: "2026-05-30", seconds: 60 }], today, 53).peakAgents).toBe(0);
  });

  test("marks days after `today` as out of range with zeroed count/level", () => {
    const cal = buildActivityCalendar([{ date: "2026-06-05", seconds: 99 }], today, 53);
    // Future activity is ignored (never in range / not summed)
    const future = findCell(cal.weeks, "2026-06-05");
    if (future) {
      expect(future.inRange).toBe(false);
      expect(future.seconds).toBe(0);
      expect(future.level).toBe(0);
    }
    expect(cal.totalInRange).toBe(0);
    expect(cal.activeDays).toBe(0);
    expect(cal.bestDay).toBeNull();
  });

  test("the last column contains today", () => {
    const cal = buildActivityCalendar([], today, 53);
    const lastCol = cal.weeks[cal.weeks.length - 1];
    expect(lastCol?.some((c) => c.date === "2026-05-31")).toBe(true);
  });

  test("emits a month label for each month boundary, first column labelled", () => {
    const cal = buildActivityCalendar([], today, 53);
    expect(cal.monthLabels[0]?.weekIndex).toBe(0);
    // Labels are non-decreasing in column index and use 3-letter month names.
    for (let i = 1; i < cal.monthLabels.length; i++) {
      expect(cal.monthLabels[i].weekIndex).toBeGreaterThan(cal.monthLabels[i - 1].weekIndex);
      expect(cal.monthLabels[i].label).toMatch(/^[A-Z][a-z]{2}$/);
    }
  });
});

// A caption is ~22px wide at `text-xs` and columns are 16px apart, so two
// captions one column apart overlap and read as one word ("AuSep"). The
// transform therefore refuses to emit a caption that a following one would
// collide with. See MIN_LABEL_COLUMN_GAP in activity-calendar.ts.
describe("buildActivityCalendar month-label spacing", () => {
  const at = (iso: string) => buildActivityCalendar([], new Date(`${iso}T12:00:00Z`), 53);
  const render = (iso: string) =>
    at(iso)
      .monthLabels.map((m) => `${m.label}@${m.weekIndex}`)
      .join(" ");

  test("drops the opening caption when the next month starts one column later", () => {
    // Before the fix these rendered "Aug@0 Sep@1" and "Nov@0 Dec@1" — 16px apart.
    expect(render("2026-09-04")).toStartWith("Sep@1 Oct@5");
    expect(render("2026-12-05")).toStartWith("Dec@1 Jan@5");
  });

  test("keeps the opening caption when it has room", () => {
    expect(render("2026-09-20")).toStartWith("Sep@0 Oct@2");
    expect(render("2026-10-15")).toStartWith("Oct@0 Nov@3");
    expect(render("2026-11-01")).toStartWith("Nov@0 Dec@5");
  });

  test("never places two captions closer than two columns, over four years", () => {
    // Four years covers every weekday/month-length alignment the window can open on.
    for (let i = 0; i < 4 * 366; i++) {
      const day = new Date(Date.UTC(2026, 0, 1) + i * 86_400_000);
      const labels = buildActivityCalendar([], day, 53).monthLabels;
      for (let j = 1; j < labels.length; j++) {
        const gap = labels[j].weekIndex - labels[j - 1].weekIndex;
        // Name the day in the failure so a regression points at a date, not an index.
        expect(`${day.toISOString().slice(0, 10)} gap=${gap}`).toBe(
          `${day.toISOString().slice(0, 10)} gap=${Math.max(gap, 2)}`,
        );
      }
    }
  });
});

// A light user — one who started recently — sees only the weeks since their first
// active day, never a year of empty squares; a long-time user keeps the year.
describe("activityCalendarWeeks", () => {
  const today = new Date("2026-05-31T12:00:00Z"); // a Sunday: its week starts today
  const weeks = (activity: { date: string; seconds: number }[]) => activityCalendarWeeks(activity, today);

  test("the thresholds: a 4-week floor, compact up to 12 weeks, otherwise the full 53-week year", () => {
    expect(ACTIVITY_COMPACT_MIN_WEEKS).toBe(4);
    expect(ACTIVITY_COMPACT_MAX_WEEKS).toBe(12);
    expect(ACTIVITY_FULL_YEAR_WEEKS).toBe(53);
  });

  test("a user with no agent time gets the 4-week floor", () => {
    expect(weeks([])).toBe(4);
    expect(weeks([{ date: "2026-01-02", seconds: 0 }])).toBe(4);
  });

  test("a user who started this week sees 4 weeks", () => {
    expect(weeks([{ date: "2026-05-31", seconds: 60 }])).toBe(4);
    expect(weeks([{ date: "2026-05-25", seconds: 60 }])).toBe(4); // last week: still the floor
  });

  test("a recent starter sees from the week of their first active day to today", () => {
    // 2026-04-20 is a Monday; its week starts Sunday 2026-04-19, seven columns back from today's.
    expect(
      weeks([
        { date: "2026-04-20", seconds: 60 },
        { date: "2026-05-30", seconds: 9_000 },
      ]),
    ).toBe(7);
  });

  test("the first active day decides, whatever the order or later activity", () => {
    expect(
      weeks([
        { date: "2026-05-30", seconds: 9_000 },
        { date: "2026-04-20", seconds: 60 },
      ]),
    ).toBe(7);
  });

  test("twelve weeks is still compact; a thirteenth week switches to the full year", () => {
    // Sunday 2026-03-15 is 11 weeks before today's week → 12 columns.
    expect(weeks([{ date: "2026-03-21", seconds: 60 }])).toBe(12);
    // Saturday 2026-03-14 belongs to the week of Sunday 2026-03-08 → 13 columns → a year.
    expect(weeks([{ date: "2026-03-14", seconds: 60 }])).toBe(53);
    expect(weeks([{ date: "2025-01-01", seconds: 60 }])).toBe(53);
  });

  test("days without agent time and days after today do not count as a first active day", () => {
    expect(
      weeks([
        { date: "2025-01-01", seconds: 0 },
        { date: "2026-05-31", seconds: 60 },
      ]),
    ).toBe(4);
    expect(weeks([{ date: "2026-06-03", seconds: 60 }])).toBe(4);
  });

  test("the compact range is the calendar's own window: its first column holds the first active day", () => {
    const activity = [{ date: "2026-04-20", seconds: 60 }];
    const cal = buildActivityCalendar(activity, today, activityCalendarWeeks(activity, today));
    expect(cal.weeks).toHaveLength(7);
    expect(cal.weeks[0]?.[0]?.date).toBe("2026-04-19");
    expect(cal.activeDays).toBe(1);
  });
});

describe("buildActivityCalendar short range", () => {
  test("the default stays the full year", () => {
    expect(buildActivityCalendar([], new Date("2026-05-31T12:00:00Z")).weeks).toHaveLength(53);
  });

  test("four weeks are captioned with the months they cover", () => {
    // Columns start Sep 13, Sep 20, Sep 27, Oct 4.
    const cal = buildActivityCalendar([], new Date("2026-10-10T12:00:00Z"), 4);
    expect(cal.monthLabels.map((m) => `${m.label}@${m.weekIndex}`)).toEqual(["Sep@0", "Oct@3"]);
  });

  test("a month that only opens the range yields to the next one instead of colliding", () => {
    // Columns start Aug 30, Sep 6, Sep 13, Sep 20: "Aug" would sit one column from "Sep".
    const cal = buildActivityCalendar([], new Date("2026-09-25T12:00:00Z"), 4);
    expect(cal.monthLabels.map((m) => `${m.label}@${m.weekIndex}`)).toEqual(["Sep@1"]);
  });
});

describe("hasAgentActivity", () => {
  test("is false for a brand-new user, so no empty grid is shown", () => {
    expect(hasAgentActivity(undefined)).toBe(false);
    expect(hasAgentActivity(null)).toBe(false);
    expect(hasAgentActivity([])).toBe(false);
    expect(hasAgentActivity([{ date: "2026-10-01", seconds: 0 }])).toBe(false);
  });

  test("is true once any day had agent time", () => {
    expect(
      hasAgentActivity([
        { date: "2026-10-01", seconds: 0 },
        { date: "2026-10-02", seconds: 1 },
      ]),
    ).toBe(true);
  });
});

describe("currentStreakDays", () => {
  const today = new Date("2026-10-23T15:00:00Z");
  test("counts consecutive active days ending today", () => {
    const activity = [
      { date: "2026-10-23", seconds: 60 },
      { date: "2026-10-22", seconds: 60 },
      { date: "2026-10-21", seconds: 60 },
      { date: "2026-10-19", seconds: 60 },
    ];
    expect(currentStreakDays(activity, today)).toBe(3);
  });
  test("a today without agent time yet keeps yesterday's streak", () => {
    expect(
      currentStreakDays(
        [
          { date: "2026-10-22", seconds: 60 },
          { date: "2026-10-21", seconds: 9 },
        ],
        today,
      ),
    ).toBe(2);
  });
  test("zero-second days and a gap before yesterday mean no streak", () => {
    expect(
      currentStreakDays(
        [
          { date: "2026-10-23", seconds: 0 },
          { date: "2026-10-20", seconds: 60 },
        ],
        today,
      ),
    ).toBe(0);
  });
});

describe("longestStreakDays", () => {
  test("finds the longest run of consecutive active days, across month ends", () => {
    expect(
      longestStreakDays([
        { date: "2026-05-30", seconds: 60 },
        { date: "2026-05-31", seconds: 60 },
        { date: "2026-06-01", seconds: 60 },
        { date: "2026-06-03", seconds: 60 },
        { date: "2026-06-04", seconds: 0 },
        { date: "2026-06-05", seconds: 60 },
      ]),
    ).toBe(3);
    expect(longestStreakDays([{ date: "2026-06-05", seconds: 60 }])).toBe(1);
    expect(longestStreakDays([])).toBe(0);
  });
});
