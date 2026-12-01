const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Compact form: "5m", "2h", "3d". Used in dense timestamps (activity feed). */
export function relativeTimeCompact(iso: string): string {
  const delta = Date.now() - Date.parse(iso);
  if (Number.isNaN(delta)) return "";
  if (delta < MINUTE) return "now";
  // Floor, not round, within each unit: rounding overflows the bucket — 59m40s
  // (still `< HOUR`) rounds to "60m" instead of rolling to "1h", and likewise
  // "24h" and "30d". `relativeTimeVerbose` already floors for this reason.
  if (delta < HOUR) return `${Math.floor(delta / MINUTE)}m`;
  if (delta < DAY) return `${Math.floor(delta / HOUR)}h`;
  return `${Math.floor(delta / DAY)}d`;
}

/** Verbose form: "5m ago", "2h ago", "3d ago". Used in task rows. */
export function relativeTimeVerbose(iso: string): string {
  const delta = Date.now() - Date.parse(iso);
  if (Number.isNaN(delta)) return "";
  if (delta < MINUTE) return "just now";
  if (delta < HOUR) return `${Math.floor(delta / MINUTE)}m ago`;
  if (delta < DAY) return `${Math.floor(delta / HOUR)}h ago`;
  if (delta < 30 * DAY) return `${Math.floor(delta / DAY)}d ago`;
  return new Date(iso).toLocaleDateString();
}
