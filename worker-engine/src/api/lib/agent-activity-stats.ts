/**
 * Pure stats for the Activity card, derived from one user's agent runs.
 *
 * A run is one prompt and the agent's own work on it, read by
 * `AGENT_RUNS_SQL` in `api/routes/user-profiles.ts`. Its end is the agent's
 * last output for that prompt, so a run never stays open: a prompt the agent
 * never answered has no end and counts no time, and a run still in progress
 * counts only the work already done.
 */

export interface AgentRun {
  /** Epoch ms of the prompt. */
  startedAt: number;
  /** Epoch ms of the agent's last output for the prompt, or null when it never answered. */
  endedAt: number | null;
  /** The model the user asked for on this turn, when recorded (last 7 days only). */
  model: string | null;
  /** The agent (provider) the user asked for on this turn, when recorded (last 7 days only). */
  provider: string | null;
}

export interface AgentActivityDay {
  /** UTC day, "YYYY-MM-DD". */
  date: string;
  /** Agent time that day, in whole seconds. */
  seconds: number;
  /** The most runs going at the same moment that day. */
  peakAgents: number;
}

export interface FavouriteThisWeek {
  model: string;
  provider: string | null;
  /** Turns with that model in the last seven days. */
  turns: number;
}

const DAY_MS = 86_400_000;
export const FAVOURITE_WINDOW_MS = 7 * DAY_MS;

function dayKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Runs with real agent time: they have an end after their start. */
function timedRuns(runs: readonly AgentRun[]): { startedAt: number; endedAt: number }[] {
  return runs.flatMap((r) =>
    r.endedAt !== null && r.endedAt > r.startedAt ? [{ startedAt: r.startedAt, endedAt: r.endedAt }] : [],
  );
}

/**
 * The single longest run, in whole seconds, and the UTC day it started (the
 * earliest on a tie). Null day when no run has any time.
 */
export function longestRun(runs: readonly AgentRun[]): { seconds: number; date: string | null } {
  let longest = 0;
  let startedAt: number | null = null;
  for (const r of timedRuns(runs)) {
    const ms = r.endedAt - r.startedAt;
    if (ms > longest || (ms === longest && startedAt !== null && r.startedAt < startedAt)) {
      longest = ms;
      startedAt = r.startedAt;
    }
  }
  return { seconds: Math.round(longest / 1000), date: startedAt === null ? null : dayKey(startedAt) };
}

/**
 * The most runs going at once on each UTC day, by a sweep over run starts and
 * ends. Intervals are half-open: a run that ends as another starts is not
 * overlapping it. A run crossing midnight counts on every day it touched.
 */
export function peakAgentsByDay(runs: readonly AgentRun[]): Map<string, number> {
  const events: [time: number, delta: 1 | -1][] = [];
  for (const r of timedRuns(runs)) events.push([r.startedAt, 1], [r.endedAt, -1]);
  // Ends before starts at the same instant.
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  const peaks = new Map<string, number>();
  const raise = (day: string, n: number) => peaks.set(day, Math.max(peaks.get(day) ?? 0, n));
  let running = 0;
  let lastTime: number | null = null;
  for (const [time, delta] of events) {
    // Runs still going carry over every midnight since the previous event.
    if (running > 0 && lastTime !== null) {
      for (let day = Math.floor(lastTime / DAY_MS) + 1; day <= Math.floor(time / DAY_MS); day++) {
        raise(dayKey(day * DAY_MS), running);
      }
    }
    running += delta;
    if (delta === 1) raise(dayKey(time), running);
    lastTime = time;
  }
  return peaks;
}

/** Agent time per UTC day, a run crossing midnight split across its days, plus each day's peak. */
export function agentActivityByDay(runs: readonly AgentRun[]): AgentActivityDay[] {
  const msByDay = new Map<string, number>();
  for (const r of timedRuns(runs)) {
    for (let from = r.startedAt; from < r.endedAt; ) {
      const to = Math.min(r.endedAt, (Math.floor(from / DAY_MS) + 1) * DAY_MS);
      const day = dayKey(from);
      msByDay.set(day, (msByDay.get(day) ?? 0) + (to - from));
      from = to;
    }
  }
  const peaks = peakAgentsByDay(runs);
  return [...msByDay.entries()]
    .map(([date, ms]) => ({ date, seconds: Math.round(ms / 1000), peakAgents: peaks.get(date) ?? 0 }))
    .filter((d) => d.seconds > 0)
    .sort((a, b) => a.date.localeCompare(b.date));
}

/** The key used on the most runs; a tie goes to the one used most recently. */
function mostUsed(
  runs: readonly AgentRun[],
  key: (r: AgentRun) => string | null,
): { key: string; count: number } | null {
  const tally = new Map<string, { count: number; last: number }>();
  for (const r of runs) {
    const k = key(r);
    if (!k) continue;
    const entry = tally.get(k) ?? { count: 0, last: 0 };
    tally.set(k, { count: entry.count + 1, last: Math.max(entry.last, r.startedAt) });
  }
  let best: { key: string; count: number; last: number } | null = null;
  for (const [k, { count, last }] of tally) {
    if (!best || count > best.count || (count === best.count && last > best.last)) best = { key: k, count, last };
  }
  return best && { key: best.key, count: best.count };
}

/**
 * The model the user started the most turns with in the last seven days, and
 * the agent they ran it on most. A turn counts even when the agent never
 * answered: the user still chose it. Null when no turn this week recorded one.
 */
export function favouriteThisWeek(runs: readonly AgentRun[], now: number): FavouriteThisWeek | null {
  const week = runs.filter((r) => r.startedAt > now - FAVOURITE_WINDOW_MS && r.startedAt <= now);
  const model = mostUsed(week, (r) => r.model);
  if (!model) return null;
  const provider = mostUsed(
    week.filter((r) => r.model === model.key),
    (r) => r.provider,
  );
  return { model: model.key, provider: provider?.key ?? null, turns: model.count };
}
