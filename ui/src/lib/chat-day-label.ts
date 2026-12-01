/** The day divider label for a chat row: "Today", "Yesterday", or a short local date. */
export function chatDayLabel(value: string, now = new Date()): string {
  const date = new Date(value);
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const day = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const delta = Math.round((start - day) / 86_400_000);
  if (delta === 0) return "Today";
  if (delta === 1) return "Yesterday";
  return date.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });
}

function localDayKey(value: string | number | null | undefined): string | null {
  if (value === null || value === undefined || value === 0 || value === "") return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

/**
 * The day divider label to draw before each row, or null for none: a label where the local day
 * changes from the row before. `previous` is the time of the row just above this list (another
 * list rendered first), so the boundary between the two lists is judged correctly. Rows without a
 * usable time get no divider and do not move the day.
 */
export function dayBreaks<T>(
  rows: readonly T[],
  getCreatedAt: (row: T) => string | number | null | undefined,
  previous?: string | number | null,
  now = new Date(),
): (string | null)[] {
  let day = localDayKey(previous);
  return rows.map((row) => {
    const createdAt = getCreatedAt(row);
    const key = localDayKey(createdAt);
    if (key === null || key === day) return null;
    day = key;
    return chatDayLabel(new Date(createdAt as string | number).toISOString(), now);
  });
}
