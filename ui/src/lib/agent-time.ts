// Human wording for agent run time on the public profile: the larger the total,
// the larger the unit, so a long-running agent reads as "3.5 days", not "84 hours".

const SECOND = { seconds: 1, name: "second" } as const;

const UNITS = [
  { seconds: 365 * 86_400, name: "year" },
  { seconds: 30 * 86_400, name: "month" },
  { seconds: 86_400, name: "day" },
  { seconds: 3_600, name: "hour" },
  { seconds: 60, name: "minute" },
] as const;

/**
 * "45 seconds", "12 minutes", "3.5 hours", "2 days", "1.2 years".
 *
 * Uses the largest unit that fits. Values under 10 keep one decimal (hours and
 * up) so "1.9 days" doesn't collapse to "1 day"; rounding is always down, so
 * the profile never claims more time than the agents actually ran.
 */
export function formatAgentTime(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const unit = UNITS.find((u) => seconds >= u.seconds) ?? SECOND;
  const raw = seconds / unit.seconds;
  const precise = unit.seconds >= 3_600 && raw < 10;
  const value = precise ? Math.floor(raw * 10) / 10 : Math.floor(raw);
  return `${value} ${unit.name}${value === 1 ? "" : "s"}`;
}

/**
 * "105 hours" for a day's agent time. Agents run side by side, so one day can
 * hold more than 24 hours of them; rolling that up into "4.4 days" reads as a
 * contradiction, so hours never become days here. Under an hour it reads like
 * `formatAgentTime`; rounding is down, as there.
 */
export function formatAgentHours(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  if (seconds < 3_600) return formatAgentTime(seconds);
  const raw = seconds / 3_600;
  const value = raw < 10 ? Math.floor(raw * 10) / 10 : Math.floor(raw);
  return `${value.toLocaleString()} hour${value === 1 ? "" : "s"}`;
}
