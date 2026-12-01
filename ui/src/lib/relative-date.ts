export function formatRelativeDate(iso: string): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "";
  const delta = Date.now() - then;
  const min = 60_000;
  const hr = 60 * min;
  const day = 24 * hr;
  if (delta < min) return "just now";
  // Floor, not round, within each unit: rounding overflows the bucket, so a
  // time still inside the branch renders the next unit's edge — "60m ago" at
  // 59m40s, "24h ago" at 23h40m, "7d ago" at 6d16h — instead of "59m ago",
  // "23h ago", "6d ago".
  if (delta < hr) return `${Math.floor(delta / min)}m ago`;
  if (delta < day) return `${Math.floor(delta / hr)}h ago`;
  if (delta < 7 * day) return `${Math.floor(delta / day)}d ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
