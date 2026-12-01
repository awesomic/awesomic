/** Default admin window: the trailing 30 days. Identical to the `30d` preset — one source of truth. */
export function defaultDateRange() {
  return computePresetRange("30d");
}

/**
 * Format a Date as a `YYYY-MM-DD` string (the wire/query format used by the admin date filters)
 * using its LOCAL calendar components. The admin date inputs and the backend window comparison
 * are wall-clock, so a UTC serialization (`toISOString().slice(0, 10)`) shifted the window by a
 * day in any non-UTC timezone — e.g. an evening in a UTC+ zone read the previous day.
 */
export function toDateStr(d: Date): string {
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export type PresetKey = "7d" | "30d" | "this_month" | "last_month" | "all_time";

export const PRESET_LABELS: Record<PresetKey, string> = {
  "7d": "7d",
  "30d": "30d",
  this_month: "This month",
  last_month: "Last month",
  all_time: "All time",
};

/** True when both bounds are set and the start is after the end (an inverted, unusable range). */
export function isInvalidDateRange(from: string, to: string): boolean {
  return Boolean(from && to && from > to);
}

/** Resolve a preset key into a `{ from, to }` range. `all_time` returns empty strings (no window). */
export function computePresetRange(key: PresetKey): { from: string; to: string } {
  const today = new Date();
  const to = toDateStr(today);

  switch (key) {
    case "7d": {
      const d = new Date();
      d.setDate(d.getDate() - 7);
      return { from: toDateStr(d), to };
    }
    case "30d": {
      const d = new Date();
      d.setDate(d.getDate() - 30);
      return { from: toDateStr(d), to };
    }
    case "this_month": {
      const d = new Date(today.getFullYear(), today.getMonth(), 1);
      return { from: toDateStr(d), to };
    }
    case "last_month": {
      const start = new Date(today.getFullYear(), today.getMonth() - 1, 1);
      const end = new Date(today.getFullYear(), today.getMonth(), 0);
      return { from: toDateStr(start), to: toDateStr(end) };
    }
    case "all_time":
      return { from: "", to: "" };
  }
}
