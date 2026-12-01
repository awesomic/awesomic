export interface LocalClockFormatOptions {
  locale?: string | readonly string[];
  timeZone?: string;
}

/**
 * Constructing an Intl.DateTimeFormat is one of the most expensive calls in the
 * platform, and the chat timeline formats every envelope on every SSE frame —
 * building a fresh one per call cost ~50ms per pass over a 3k-envelope
 * transcript. The option set is tiny and closed, so cache one formatter per
 * distinct locale/timeZone pair.
 */
const CLOCK_FORMATTERS = new Map<string, Intl.DateTimeFormat>();
let cachedForOffset: number | null = null;

function clockFormatter(options: LocalClockFormatOptions): Intl.DateTimeFormat {
  // A formatter with no explicit zone pins the device zone it was built in, and
  // the desktop app runs for days: rebuild when the device's UTC offset moves
  // (travel, a changed OS setting) so times follow the clock without a reload.
  const offset = new Date().getTimezoneOffset();
  if (offset !== cachedForOffset) {
    CLOCK_FORMATTERS.clear();
    cachedForOffset = offset;
  }
  const locale = options.locale;
  const localeKey = locale === undefined ? "" : Array.isArray(locale) ? locale.join(",") : String(locale);
  const key = `${localeKey}|${options.timeZone ?? ""}`;
  const cached = CLOCK_FORMATTERS.get(key);
  if (cached) return cached;
  const formatter = new Intl.DateTimeFormat(locale, {
    hour: "numeric",
    minute: "2-digit",
    ...(options.timeZone ? { timeZone: options.timeZone } : {}),
  });
  CLOCK_FORMATTERS.set(key, formatter);
  return formatter;
}

export function formatLocalClock(value: string | number | Date, options: LocalClockFormatOptions = {}): string {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return "";

  return clockFormatter(options).format(date);
}
