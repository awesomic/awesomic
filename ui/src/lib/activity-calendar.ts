// Pure derivation of a GitHub-style contribution calendar from sparse daily
// agent time (seconds). No React, no clock reads — `today` is passed in so the
// transform is fully deterministic and unit-testable. All date math is done in
// UTC to match the backend's UTC day bucketing.

export type ActivityLevel = 0 | 1 | 2 | 3 | 4;

export interface CalendarCell {
  /** "YYYY-MM-DD" (UTC). */
  date: string;
  seconds: number;
  level: ActivityLevel;
  /** False for trailing days in the last column that fall after `today`. */
  inRange: boolean;
}

export interface MonthLabel {
  /** Column index the label sits above. */
  weekIndex: number;
  label: string;
}

/**
 * Minimum distance, in columns, between two month captions.
 *
 * A caption is rendered at `weekIndex * 16px` (a 12px cell plus a 4px gap) and a
 * three-letter uppercase month at `text-xs` with wide tracking measures about 28px, so captions one column
 * apart overlap and read as one word ("AuSep"). Two columns is 32px, which
 * clears the widest caption. Consumers must keep their column step in step with
 * this constant; `ActivityGraph` is the only one today.
 */
const MIN_LABEL_COLUMN_GAP = 2;

export interface ActivityCalendar {
  /** Columns (weeks) of 7 cells each, Sunday → Saturday. */
  weeks: CalendarCell[][];
  /**
   * One caption per month start, left to right, always at least
   * `MIN_LABEL_COLUMN_GAP` columns apart so captions never overlap.
   */
  monthLabels: MonthLabel[];
  /** Agent seconds across in-range days. */
  totalInRange: number;
  /** In-range days with any agent time. */
  activeDays: number;
  /** The in-range day with the most agent time (earliest on a tie), or null. */
  bestDay: CalendarCell | null;
  /** The most agents running at once on any in-range day. */
  peakAgents: number;
  /** The in-range day that reached `peakAgents` (earliest on a tie), or null without one. */
  peakDay: string | null;
}

/** A day of agent time as the API sends it; `peakAgents` is the most agents running at once that day. */
export interface ActivityInputDay {
  date: string;
  seconds: number;
  peakAgents?: number;
}

const DAY_MS = 86_400_000;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function toUtcMidnight(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

function addDays(d: Date, n: number): Date {
  return new Date(d.getTime() + n * DAY_MS);
}

function dayKey(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Intensity levels relative to this user's own active days in the shown range.
 *
 * A fixed scale made every day of a heavy user the top level, and every day of
 * a light user the bottom one, so the grid read as one flat colour. Instead a
 * day's level is its rank among the user's non-zero days: the busiest quarter
 * is level 4, the lightest quarter level 1. Ties share the higher rank, so equal
 * days look equal and the busiest day is always level 4. Zero stays level 0.
 */
export function relativeActivityLevels(seconds: readonly number[]): ActivityLevel[] {
  const active = seconds.filter((s) => s > 0);
  return seconds.map((s) => {
    if (s <= 0) return 0;
    // Active days at or below this one, so ties share the higher rank.
    const atOrBelow = active.filter((other) => other <= s).length;
    return Math.max(1, Math.ceil((4 * atOrBelow) / active.length)) as ActivityLevel;
  });
}

/** A year of columns: 52 full weeks plus the week containing today. */
export const ACTIVITY_FULL_YEAR_WEEKS = 53;
/** The narrowest compact range, so a first-week user still sees a small grid, not one column. */
export const ACTIVITY_COMPACT_MIN_WEEKS = 4;
/**
 * The widest compact range. A user whose first active day falls within this many
 * week columns of today (counting today's) is a light user and sees only their
 * own weeks; anyone who started earlier gets the full year. About three months:
 * up to here the full year would be mostly empty squares before the first run.
 */
export const ACTIVITY_COMPACT_MAX_WEEKS = 12;

/**
 * How many week columns the calendar shows. A light user — whose first day with
 * agent time is at most `ACTIVITY_COMPACT_MAX_WEEKS` columns back — sees from that
 * week to today, never fewer than `ACTIVITY_COMPACT_MIN_WEEKS`; a user with no
 * agent time gets the floor. Everyone else keeps the full year. Days without
 * agent time and days after `today` never count as the first active day.
 */
export function activityCalendarWeeks(activity: ReadonlyArray<{ date: string; seconds: number }>, today: Date): number {
  const todayUtc = toUtcMidnight(today);
  const todayKey = dayKey(todayUtc);
  let first: string | null = null;
  for (const { date, seconds } of activity) {
    if (seconds > 0 && date <= todayKey && (first === null || date < first)) first = date;
  }
  if (first === null) return ACTIVITY_COMPACT_MIN_WEEKS;

  const firstDay = new Date(`${first}T00:00:00Z`);
  const firstSunday = addDays(firstDay, -firstDay.getUTCDay());
  const lastSunday = addDays(todayUtc, -todayUtc.getUTCDay());
  const span = Math.round((lastSunday.getTime() - firstSunday.getTime()) / (7 * DAY_MS)) + 1;
  if (span > ACTIVITY_COMPACT_MAX_WEEKS) return ACTIVITY_FULL_YEAR_WEEKS;
  return Math.max(span, ACTIVITY_COMPACT_MIN_WEEKS);
}

/**
 * Build a `weeks`-column calendar ending on the week containing `today`; the
 * default is the full year, `activityCalendarWeeks` picks a shorter range for a
 * light user. Each column starts on Sunday; the final column may contain future
 * (out-of-range) trailing days, which are returned with `inRange: false`.
 */
export function buildActivityCalendar(
  activity: ReadonlyArray<ActivityInputDay>,
  today: Date,
  weeks = ACTIVITY_FULL_YEAR_WEEKS,
): ActivityCalendar {
  const secondsByDay = new Map<string, number>();
  const peakByDay = new Map<string, number>();
  for (const { date, seconds, peakAgents = 0 } of activity) {
    // A day may legitimately repeat if upstream didn't aggregate; sum to be safe.
    secondsByDay.set(date, (secondsByDay.get(date) ?? 0) + seconds);
    peakByDay.set(date, Math.max(peakByDay.get(date) ?? 0, peakAgents));
  }

  const todayUtc = toUtcMidnight(today);
  const lastSunday = addDays(todayUtc, -todayUtc.getUTCDay());
  const firstSunday = addDays(lastSunday, -(weeks - 1) * 7);

  const cols: CalendarCell[][] = [];
  const monthLabels: MonthLabel[] = [];
  let totalInRange = 0;
  let activeDays = 0;
  let bestDay: CalendarCell | null = null;
  let peakAgents = 0;
  let peakDay: string | null = null;
  let prevMonth = -1;

  for (let w = 0; w < weeks; w++) {
    const column: CalendarCell[] = [];
    const columnStart = addDays(firstSunday, w * 7);
    // Label a column the first time its Sunday lands in a new month.
    const colMonth = columnStart.getUTCMonth();
    if (colMonth !== prevMonth) {
      // A caption too close to the previous one would overlap it. Keep the later
      // caption and drop the earlier: the later month owns every column that
      // follows, while the dropped one holds at most a partial first week at the
      // very left edge. Only the window's opening column can lose its caption —
      // a full month is at least four columns wide, so interior captions are
      // never this close.
      const previous = monthLabels[monthLabels.length - 1];
      if (previous && w - previous.weekIndex < MIN_LABEL_COLUMN_GAP) monthLabels.pop();
      monthLabels.push({ weekIndex: w, label: MONTHS[colMonth] ?? "" });
      prevMonth = colMonth;
    }
    for (let d = 0; d < 7; d++) {
      const cellDate = addDays(columnStart, d);
      const inRange = cellDate.getTime() <= todayUtc.getTime();
      const key = dayKey(cellDate);
      const seconds = inRange ? (secondsByDay.get(key) ?? 0) : 0;
      totalInRange += seconds;
      if (seconds > 0) activeDays++;
      const peak = inRange ? (peakByDay.get(key) ?? 0) : 0;
      if (peak > peakAgents) {
        peakAgents = peak;
        peakDay = key;
      }
      const cell: CalendarCell = { date: key, seconds, level: 0, inRange };
      if (seconds > (bestDay?.seconds ?? 0)) bestDay = cell;
      column.push(cell);
    }
    cols.push(column);
  }

  // Levels are relative to the days shown, so they are set once every day is known.
  const cells = cols.flat();
  const levels = relativeActivityLevels(cells.map((c) => c.seconds));
  cells.forEach((cell, i) => {
    cell.level = levels[i] ?? 0;
  });

  return { weeks: cols, monthLabels, totalInRange, activeDays, bestDay, peakAgents, peakDay };
}

/** True when at least one day had agent time. A brand-new user has none, and gets no empty grid. */
export function hasAgentActivity(activity: readonly { seconds: number }[] | null | undefined): boolean {
  return activity?.some((day) => day.seconds > 0) ?? false;
}

/**
 * Days in a row with agent time, ending today. A today without agent time yet
 * does not break the streak: it still counts back from yesterday.
 */
export function currentStreakDays(activity: ReadonlyArray<{ date: string; seconds: number }>, today: Date): number {
  const active = new Set(activity.filter((d) => d.seconds > 0).map((d) => d.date));
  let day = toUtcMidnight(today);
  if (!active.has(dayKey(day))) day = addDays(day, -1);
  let streak = 0;
  while (active.has(dayKey(day))) {
    streak++;
    day = addDays(day, -1);
  }
  return streak;
}

/** The most days in a row with agent time, anywhere in `activity`. */
export function longestStreakDays(activity: ReadonlyArray<{ date: string; seconds: number }>): number {
  const days = [...new Set(activity.filter((d) => d.seconds > 0).map((d) => d.date))].sort();
  let longest = 0;
  let run = 0;
  let previous: string | null = null;
  for (const date of days) {
    run = previous !== null && dayKey(addDays(new Date(`${previous}T00:00:00Z`), 1)) === date ? run + 1 : 1;
    longest = Math.max(longest, run);
    previous = date;
  }
  return longest;
}
