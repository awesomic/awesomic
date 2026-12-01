/**
 * Pure recurrence math for scheduled agent runs. No IO, no pool, no dependency
 * — native `Date` + `Intl.DateTimeFormat` only (adding luxon/cron would be a
 * §6 new-dependency gate), which is why the five-field cron parser lives here. Timezone-aware kinds resolve a wall-clock time in the
 * schedule's IANA zone and convert back to a UTC instant, correcting for DST.
 *
 * `computeNextRunAt` returns the first instant STRICTLY after `fromInstant`, or
 * `null` when the recurrence has no further occurrence (a fired one-shot).
 */

export type Recurrence =
  | { kind: "once"; runAt: string }
  | { kind: "interval"; everyMinutes: number }
  | { kind: "daily"; hour: number; minute: number }
  | { kind: "weekly"; days: number[]; hour: number; minute: number }
  | { kind: "monthly"; day: number; hour: number; minute: number }
  /** Standard five-field cron (`minute hour day-of-month month day-of-week`) in the schedule's timezone. */
  | { kind: "cron"; expression: string };

/** Floor on interval cadence — guards runaway cost (daemon polls ~30s). */
export const RECURRENCE_MIN_INTERVAL_MINUTES = 15;

const MINUTE_MS = 60_000;

// ── timezone helpers ────────────────────────────────────────────────────────

interface ZonedParts {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hour: number; // 0-23
  minute: number;
  second: number;
  weekday: number; // 0=Sun .. 6=Sat
}

const WEEKDAY_INDEX: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function zonedParts(instant: Date, timeZone: string): ZonedParts {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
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
    second: Number(parts.second),
    weekday: WEEKDAY_INDEX[parts.weekday as string] ?? 0,
  };
}

/** (local wall-clock − UTC) in ms at this instant for the given zone. */
function tzOffsetMs(instant: Date, timeZone: string): number {
  const p = zonedParts(instant, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - instant.getTime();
}

/**
 * Convert a desired wall-clock time in `timeZone` to a UTC instant. Two-pass
 * offset correction handles DST boundaries (the first guess can sit on the
 * wrong side of a transition). Non-existent times (spring-forward) resolve to a
 * real, finite instant just after the gap.
 */
function zonedWallClockToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): Date {
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0);
  let ts = guess - tzOffsetMs(new Date(guess), timeZone);
  ts = guess - tzOffsetMs(new Date(ts), timeZone);
  return new Date(ts);
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate(); // month is 1-12 → day 0 of next month
}

/** Advance a (year, month1to12, day) tuple by N calendar days, normalising rollover. */
function addDays(year: number, month: number, day: number, n: number): { year: number; month: number; day: number } {
  const d = new Date(Date.UTC(year, month - 1, day + n));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

// ── cron ────────────────────────────────────────────────────────────────────

class RecurrenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecurrenceError";
  }
}

const CRON_EXPRESSION_MAX_LENGTH = 120;

const CRON_MACROS: Record<string, string> = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
};

const MONTH_NAMES = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const DAY_NAMES = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

interface CronFieldSpec {
  label: string;
  min: number;
  max: number;
  /** Name → value aliases, e.g. JAN → 1. */
  names?: Record<string, number>;
}

const CRON_FIELDS: readonly CronFieldSpec[] = [
  { label: "minute", min: 0, max: 59 },
  { label: "hour", min: 0, max: 23 },
  { label: "day-of-month", min: 1, max: 31 },
  { label: "month", min: 1, max: 12, names: Object.fromEntries(MONTH_NAMES.map((name, i) => [name, i + 1])) },
  // 7 is accepted as Sunday and folded onto 0 after parsing.
  { label: "day-of-week", min: 0, max: 7, names: Object.fromEntries(DAY_NAMES.map((name, i) => [name, i])) },
];

interface CronSpec {
  minutes: number[];
  hours: number[];
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  /** A literal `*` field. Standard cron ORs day-of-month and day-of-week only when BOTH are restricted. */
  domRestricted: boolean;
  dowRestricted: boolean;
}

function cronValue(raw: string, spec: CronFieldSpec): number {
  const named = spec.names?.[raw.toUpperCase()];
  if (named !== undefined) return named;
  if (!/^\d+$/.test(raw)) throw new RecurrenceError(`cron ${spec.label} "${raw}" is not a number`);
  const value = Number(raw);
  if (value < spec.min || value > spec.max) {
    throw new RecurrenceError(`cron ${spec.label} ${value} is outside ${spec.min}-${spec.max}`);
  }
  return value;
}

// One field (`*`, `5`, `1-5`, `*/15`, `10-50/10`, `MON,WED`) → its sorted values.
function parseCronField(field: string, spec: CronFieldSpec): number[] {
  const values = new Set<number>();
  for (const part of field.split(",")) {
    const [range, stepRaw, ...rest] = part.split("/");
    if (!range || rest.length > 0) throw new RecurrenceError(`cron ${spec.label} "${part}" is malformed`);
    let step = 1;
    if (stepRaw !== undefined) {
      if (!/^\d+$/.test(stepRaw) || Number(stepRaw) < 1) {
        throw new RecurrenceError(`cron ${spec.label} step "${stepRaw}" must be a positive integer`);
      }
      step = Number(stepRaw);
    }
    let start: number;
    let end: number;
    if (range === "*") {
      start = spec.min;
      end = spec.max;
    } else if (range.includes("-")) {
      const [lo, hi, ...extra] = range.split("-");
      if (!lo || !hi || extra.length > 0) throw new RecurrenceError(`cron ${spec.label} range "${range}" is malformed`);
      start = cronValue(lo, spec);
      end = cronValue(hi, spec);
      if (start > end) throw new RecurrenceError(`cron ${spec.label} range "${range}" runs backwards`);
    } else {
      start = cronValue(range, spec);
      // `5/15` means "from 5, every 15" (to the field max), as in Vixie cron.
      end = stepRaw === undefined ? start : spec.max;
    }
    for (let v = start; v <= end; v += step) values.add(v);
  }
  return [...values].sort((a, b) => a - b);
}

/** Expand a macro and collapse whitespace; the result is what gets persisted. */
function normalizeCronExpression(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new RecurrenceError("cron.expression must be a non-empty string");
  }
  if (raw.length > CRON_EXPRESSION_MAX_LENGTH) {
    throw new RecurrenceError(`cron.expression must be at most ${CRON_EXPRESSION_MAX_LENGTH} characters`);
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith("@")) {
    const expanded = CRON_MACROS[trimmed.toLowerCase()];
    if (!expanded) throw new RecurrenceError(`unsupported cron macro ${trimmed}`);
    return expanded;
  }
  return trimmed.split(/\s+/).join(" ");
}

function parseCronSpec(expression: string): CronSpec {
  const fields = expression.split(" ");
  if (fields.length !== 5) {
    throw new RecurrenceError("cron.expression must have five fields: minute hour day-of-month month day-of-week");
  }
  const [minute, hour, dom, month, dow] = fields as [string, string, string, string, string];
  const daysOfWeek = new Set(parseCronField(dow, CRON_FIELDS[4] as CronFieldSpec).map((d) => d % 7));
  return {
    minutes: parseCronField(minute, CRON_FIELDS[0] as CronFieldSpec),
    hours: parseCronField(hour, CRON_FIELDS[1] as CronFieldSpec),
    daysOfMonth: new Set(parseCronField(dom, CRON_FIELDS[2] as CronFieldSpec)),
    months: new Set(parseCronField(month, CRON_FIELDS[3] as CronFieldSpec)),
    daysOfWeek,
    domRestricted: dom !== "*",
    dowRestricted: dow !== "*",
  };
}

function cronDayMatches(spec: CronSpec, year: number, month: number, day: number): boolean {
  if (!spec.months.has(month)) return false;
  const domMatch = spec.daysOfMonth.has(day);
  const dowMatch = spec.daysOfWeek.has(new Date(Date.UTC(year, month - 1, day)).getUTCDay());
  if (spec.domRestricted && spec.dowRestricted) return domMatch || dowMatch;
  return domMatch && dowMatch;
}

/**
 * Longest search: eight years plus a day reaches every Feb 29 a valid spec can
 * name. Leap days are usually four years apart, but a century that is not
 * divisible by 400 skips one (2096 → 2104).
 */
const CRON_SEARCH_DAYS = 366 * 8 + 1;

function nextCronRun(spec: CronSpec, fromInstant: Date, timezone: string): Date | null {
  const fromMs = fromInstant.getTime();
  const base = zonedParts(fromInstant, timezone);
  for (let i = 0; i < CRON_SEARCH_DAYS; i++) {
    const { year, month, day } = addDays(base.year, base.month, base.day, i);
    if (!cronDayMatches(spec, year, month, day)) continue;
    for (const hour of spec.hours) {
      for (const minute of spec.minutes) {
        const candidate = zonedWallClockToUtc(year, month, day, hour, minute, timezone);
        if (candidate.getTime() > fromMs) return candidate;
      }
    }
  }
  return null;
}

/**
 * Smallest gap, in minutes, between two fires of the spec's times of day,
 * counting the wrap from the last fire of one day to the first of the next.
 * Conservative on purpose: it assumes consecutive days can both fire.
 */
function cronMinGapMinutes(spec: CronSpec): number {
  const times = spec.hours.flatMap((h) => spec.minutes.map((m) => h * 60 + m)).sort((a, b) => a - b);
  if (times.length === 1) return 24 * 60;
  let gap = (times[0] as number) + 24 * 60 - (times[times.length - 1] as number);
  for (let i = 1; i < times.length; i++) gap = Math.min(gap, (times[i] as number) - (times[i - 1] as number));
  return gap;
}

/** A restricted day-of-month that no restricted month can hold (e.g. `31 2`) would never fire. */
function cronCanFire(spec: CronSpec): boolean {
  if (spec.dowRestricted && spec.domRestricted) return true;
  // Leap-year February (29 days) is the most generous month length.
  const longest = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return [...spec.months].some((m) => [...spec.daysOfMonth].some((d) => d <= (longest[m - 1] as number)));
}

// ── public API ──────────────────────────────────────────────────────────────

export function computeNextRunAt(recurrence: Recurrence, fromInstant: Date, timezone: string): Date | null {
  const fromMs = fromInstant.getTime();

  switch (recurrence.kind) {
    case "once": {
      const at = new Date(recurrence.runAt).getTime();
      return at > fromMs ? new Date(at) : null;
    }
    case "interval":
      return new Date(fromMs + recurrence.everyMinutes * MINUTE_MS);
    case "daily": {
      const base = zonedParts(fromInstant, timezone);
      for (let i = 0; i < 2; i++) {
        const { year, month, day } = addDays(base.year, base.month, base.day, i);
        const candidate = zonedWallClockToUtc(year, month, day, recurrence.hour, recurrence.minute, timezone);
        if (candidate.getTime() > fromMs) return candidate;
      }
      // Defensive: at most the next day is ever needed.
      const t = addDays(base.year, base.month, base.day, 1);
      return zonedWallClockToUtc(t.year, t.month, t.day, recurrence.hour, recurrence.minute, timezone);
    }
    case "weekly": {
      const base = zonedParts(fromInstant, timezone);
      const wanted = new Set(recurrence.days);
      for (let i = 0; i < 8; i++) {
        const { year, month, day } = addDays(base.year, base.month, base.day, i);
        const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
        if (!wanted.has(weekday)) continue;
        const candidate = zonedWallClockToUtc(year, month, day, recurrence.hour, recurrence.minute, timezone);
        if (candidate.getTime() > fromMs) return candidate;
      }
      return null;
    }
    case "monthly": {
      const base = zonedParts(fromInstant, timezone);
      for (let i = 0; i < 2; i++) {
        const year = base.year + Math.floor((base.month - 1 + i) / 12);
        const month = ((base.month - 1 + i) % 12) + 1;
        const day = Math.min(recurrence.day, daysInMonth(year, month));
        const candidate = zonedWallClockToUtc(year, month, day, recurrence.hour, recurrence.minute, timezone);
        if (candidate.getTime() > fromMs) return candidate;
      }
      return null;
    }
    case "cron":
      return nextCronRun(parseCronSpec(recurrence.expression), fromInstant, timezone);
  }
}

// ── validation ────────────────────────────────────────────────────────────

function isInt(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

function isIso(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(new Date(value).getTime());
}

/** Validate the SHAPE of an LLM/client-supplied recurrence; returns it typed or throws. */
export function parseRecurrence(value: unknown): Recurrence {
  if (!value || typeof value !== "object") throw new RecurrenceError("recurrence must be an object");
  const r = value as Record<string, unknown>;
  switch (r.kind) {
    case "once":
      if (!isIso(r.runAt)) throw new RecurrenceError("once.runAt must be an ISO 8601 datetime");
      return { kind: "once", runAt: new Date(r.runAt as string).toISOString() };
    case "interval":
      if (!isInt(r.everyMinutes, 1, 60 * 24 * 366))
        throw new RecurrenceError("interval.everyMinutes must be a positive integer");
      return { kind: "interval", everyMinutes: r.everyMinutes as number };
    case "daily":
      if (!isInt(r.hour, 0, 23) || !isInt(r.minute, 0, 59))
        throw new RecurrenceError("daily requires hour 0-23 and minute 0-59");
      return { kind: "daily", hour: r.hour as number, minute: r.minute as number };
    case "weekly": {
      if (!Array.isArray(r.days) || r.days.length === 0)
        throw new RecurrenceError("weekly.days must be a non-empty array");
      const days = Array.from(new Set(r.days));
      if (!days.every((d) => isInt(d, 0, 6)))
        throw new RecurrenceError("weekly.days must contain integers 0-6 (0=Sunday)");
      if (!isInt(r.hour, 0, 23) || !isInt(r.minute, 0, 59))
        throw new RecurrenceError("weekly requires hour 0-23 and minute 0-59");
      return {
        kind: "weekly",
        days: (days as number[]).sort((a, b) => a - b),
        hour: r.hour as number,
        minute: r.minute as number,
      };
    }
    case "monthly":
      if (!isInt(r.day, 1, 31)) throw new RecurrenceError("monthly.day must be 1-31");
      if (!isInt(r.hour, 0, 23) || !isInt(r.minute, 0, 59))
        throw new RecurrenceError("monthly requires hour 0-23 and minute 0-59");
      return { kind: "monthly", day: r.day as number, hour: r.hour as number, minute: r.minute as number };
    case "cron": {
      const expression = normalizeCronExpression(r.expression);
      const spec = parseCronSpec(expression);
      if (!cronCanFire(spec)) throw new RecurrenceError(`cron "${expression}" never matches a real date`);
      return { kind: "cron", expression };
    }
    default:
      throw new RecurrenceError(`unknown recurrence kind: ${String(r.kind)}`);
  }
}

/** True if the IANA timezone is resolvable by the runtime. */
export function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/** Full validation at a write boundary: shape + min-interval + timezone. Throws on invalid. */
export function validateRecurrence(value: unknown, timezone: string): Recurrence {
  const recurrence = parseRecurrence(value);
  if (recurrence.kind === "interval" && recurrence.everyMinutes < RECURRENCE_MIN_INTERVAL_MINUTES) {
    throw new RecurrenceError(`interval must be at least ${RECURRENCE_MIN_INTERVAL_MINUTES} minutes`);
  }
  if (
    recurrence.kind === "cron" &&
    cronMinGapMinutes(parseCronSpec(recurrence.expression)) < RECURRENCE_MIN_INTERVAL_MINUTES
  ) {
    throw new RecurrenceError(`cron runs must be at least ${RECURRENCE_MIN_INTERVAL_MINUTES} minutes apart`);
  }
  if (!isValidTimezone(timezone)) {
    throw new RecurrenceError(`invalid timezone: ${timezone}`);
  }
  return recurrence;
}
