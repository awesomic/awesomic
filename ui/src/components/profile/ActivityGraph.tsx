import { Flame, Info } from "lucide-react";
import { type CSSProperties, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
// Relative imports for the new modules: the `@/` alias flakes in bun test until
// cached, silently dropping unrelated specs (AGENTS.md § Conditional gotchas).
import type { ActivityDay, FavouriteThisWeek } from "../../api/profiles";
import {
  type ActivityLevel,
  activityCalendarWeeks,
  buildActivityCalendar,
  type CalendarCell,
  currentStreakDays,
  longestStreakDays,
} from "../../lib/activity-calendar";
import { getAgentProviderLabel } from "../../lib/agent-models";
import { formatAgentHours, formatAgentTime } from "../../lib/agent-time";
import { runtimeModelLabel } from "../../lib/runtime-model-label";
import { ClaudeBadgeIcon } from "../icons";
import { FireIcon, InformationCircleIcon } from "../maia/hugeicons";
import { ChatProviderLogo } from "../project/chat-status-marker";
import { Popover, PopoverContent, PopoverTrigger, ScopedIcon } from "../ui";
import { cn } from "../ui/cn";

interface ActivityGraphProps {
  activity: ActivityDay[];
  longestRunSeconds: number;
  /** The UTC day the longest run started; null shows no date under it. */
  longestRunDate: string | null;
  /** The model the user picked most this week; null for none. */
  favouriteThisWeek: FavouriteThisWeek | null;
  /** Tokens over the grid's year; null hides the stat (a visitor, or an older worker). */
  totalTokens: number | null;
  /** The output share of `totalTokens`; with the year's agent time it is the token speed. Null hides the speed. */
  outputTokens: number | null;
  /** Kept for callers; the card reads the same for owner and visitor. */
  isOwner: boolean;
  /** Cap on week columns, for small cards (Recents shows the last few months). */
  maxWeeks?: number;
}

// The year turns through its seasons: winter blue, spring green, summer orange to
// red, autumn gold, and back. Each day takes its own colour on that wheel, blended
// between the anchors, so the grid shifts gradually instead of in monthly steps.
// Anchors are [day of year, r, g, b]; the last one wraps into the first.
type Anchor = readonly [day: number, r: number, g: number, b: number];
const WINTER: Anchor = [15, 59, 130, 246]; // mid-January: winter blue
const SEASON_ANCHORS: readonly Anchor[] = [
  WINTER,
  [60, 56, 189, 248], // March: late-winter light blue
  [100, 34, 197, 94], // April: spring green
  [145, 132, 204, 22], // late May: lime
  [180, 249, 115, 22], // late June: summer orange
  [215, 239, 68, 68], // early August: red
  [262, 250, 204, 21], // September: autumn yellow
  [310, 217, 119, 6], // November: gold
];

function dayOfYear(date: string): number {
  const d = Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)));
  return Math.floor((d - Date.UTC(Number(date.slice(0, 4)), 0, 1)) / 86_400_000) + 1;
}

/** The season's colour for a "YYYY-MM-DD" day, as "r g b" for `rgb(... / alpha)`. */
export function seasonColor(date: string): string {
  const day = dayOfYear(date);
  const at = day < WINTER[0] ? day + 365 : day;
  for (const [i, from] of SEASON_ANCHORS.entries()) {
    const to = SEASON_ANCHORS[i + 1] ?? WINTER;
    const end = to === WINTER ? WINTER[0] + 365 : to[0];
    if (at >= from[0] && at < end) {
      const t = (at - from[0]) / (end - from[0]);
      const mix = (k: 1 | 2 | 3) => Math.round(from[k] + (to[k] - from[k]) * t);
      return `${mix(1)} ${mix(2)} ${mix(3)}`;
    }
  }
  return `${WINTER[1]} ${WINTER[2]} ${WINTER[3]}`;
}

// A day's strength is linear between the user's lightest and busiest shown day:
// the busiest is full colour, the lightest still a visible tint.
const MIN_ALPHA = 0.14;

export function dayAlpha(seconds: number, min: number, max: number): number {
  if (seconds <= 0) return 0;
  if (max <= min) return 1;
  return MIN_ALPHA + (1 - MIN_ALPHA) * ((seconds - min) / (max - min));
}

function squareStyle(seconds: number, date: string, min: number, max: number): CSSProperties | undefined {
  const alpha = dayAlpha(seconds, min, max);
  return alpha > 0 ? { backgroundColor: `rgb(${seasonColor(date)} / ${alpha.toFixed(3)})` } : undefined;
}

function daysCount(n: number): string {
  return `${n.toLocaleString()} day${n === 1 ? "" : "s"}`;
}

/**
 * "🔥 14 day streak · 101 active days" beside the card title: days in a row with
 * agent time, then the days with any in the weeks the grid shows (the card's
 * `maxWeeks`, as the grid gets). Both say how often the user shows up, so they
 * sit together; the best streak follows in the title and for screen readers. The
 * flame takes today's season colour, so it reads as part of the grid. No streak
 * shows the active days alone.
 */
export function ActivityStreak({ activity, maxWeeks }: { activity: ActivityDay[]; maxWeeks?: number }) {
  const today = new Date();
  const days = currentStreakDays(activity, today);
  const weeks = activityCalendarWeeks(activity, today);
  const active = buildActivityCalendar(activity, today, maxWeeks ? Math.min(weeks, maxWeeks) : weeks).activeDays;
  if (active === 0) return null;
  const activeLabel = `${active.toLocaleString()} active day${active === 1 ? "" : "s"}`;
  const best = `Best streak: ${daysCount(longestStreakDays(activity))}`;
  return (
    <span className="flex items-center gap-1.5 text-sm font-medium text-foreground">
      {days > 0 && (
        <span className="flex items-center gap-1" title={best}>
          {/* The icon draws in currentColor, so the season colour sits on its wrapper. */}
          <span
            className="flex shrink-0"
            style={{ color: `rgb(${seasonColor(today.toISOString().slice(0, 10))})` }}
            aria-hidden="true"
          >
            <ScopedIcon lucide={Flame} hugeicons={FireIcon} className="size-4 shrink-0" />
          </span>
          {days.toLocaleString()} day streak
          {/* A title is never announced or shown on touch, so the best streak is spoken too. */}
          <span className="sr-only"> ({best})</span>
        </span>
      )}
      {days > 0 && (
        <span className="text-muted-foreground" aria-hidden="true">
          ·
        </span>
      )}
      <span className="text-muted-foreground">{activeLabel}</span>
    </span>
  );
}

// Legend swatches sit at even steps of the linear scale from lightest to busiest day.
const LEVEL_RANGE: Record<ActivityLevel, string> = {
  0: "No agent time",
  1: "Near your lightest day",
  2: "Lighter",
  3: "Busier",
  4: "Near your busiest day",
};

function dayLabel(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

function cellSummary(cell: CalendarCell): string {
  // Hours, never days, as on Best day: parallel agents can fill more than 24 a day.
  const time = cell.seconds > 0 ? `${formatAgentHours(cell.seconds)} of agent time` : "No agent time";
  return `${time} · ${dayLabel(cell.date)}`;
}

/**
 * One compact stat in the strip: small muted label, small value with an optional
 * leading mark, and an optional muted line under it; `title` holds the long form.
 * A line under a marked value starts under the value, not the mark.
 */
function Stat({
  label,
  value,
  icon,
  sub,
  info,
  title,
  srDetail,
  className,
}: {
  label: string;
  value: string;
  icon?: ReactNode;
  /** A short muted line under the value, e.g. the agent under the model. */
  sub?: string | undefined;
  /** An (i) beside the label that opens this explanation; tap or click, so it works on touch too. */
  info?: ReactNode;
  title?: string | undefined;
  /** Read after the value by screen readers only, e.g. the agent a mark stands for. */
  srDetail?: string | undefined;
  className?: string;
}) {
  return (
    <div className={cn("shrink-0", className)} title={title}>
      <dt className="flex items-center gap-1 text-xs text-muted-foreground">
        {label}
        {info && <StatInfo label={label}>{info}</StatInfo>}
      </dt>
      <dd className="mt-1 text-sm font-semibold tabular-nums text-foreground">
        <span className="flex items-center gap-1.5">
          {icon && <span aria-hidden="true">{icon}</span>}
          {value}
          {srDetail && <span className="sr-only">{srDetail}</span>}
        </span>
        {sub && (
          // The mark is a size-5 slot plus the gap-1.5 after it.
          <span className={cn("mt-0.5 block text-xs font-normal text-muted-foreground", icon && "pl-6.5")}>{sub}</span>
        )}
      </dd>
    </div>
  );
}

function StatInfo({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Popover>
      <PopoverTrigger
        // A 24px tap target around the small icon, pulled back so the label does not move.
        className="-m-1 inline-flex size-6 items-center justify-center rounded-full text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        aria-label={`About ${label.toLowerCase()}`}
      >
        <ScopedIcon lucide={Info} hugeicons={InformationCircleIcon} className="size-3.5" />
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 p-3 text-xs leading-relaxed text-muted-foreground">
        {children}
      </PopoverContent>
    </Popover>
  );
}

// "48.2M" in the strip; the exact count lives in the stat's title.
const COMPACT_NUMBER = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });

/**
 * The favourite's agent as a mark before the model name. Claude reads as its white
 * spark on a coral disc; any other agent keeps the logo its chat rows carry.
 */
function FavouriteAgentMark({ provider }: { provider: string }) {
  if (provider === "claude") {
    return <ClaudeBadgeIcon className="size-5 shrink-0" />;
  }
  return (
    <ChatProviderLogo
      provider={provider as Parameters<typeof ChatProviderLogo>[0]["provider"]}
      running={false}
      unread={false}
      // The same slot size as Claude's badge.
      className="size-5"
    />
  );
}

/** "4.4× a full day" for a day holding more than 24 hours of agent time; rounded down. */
function fullDaysMultiple(seconds: number): string | undefined {
  const multiple = Math.floor((seconds / 86_400) * 10) / 10;
  return multiple > 1 ? `${multiple}× a full day` : undefined;
}

/**
 * "38 tok/s avg": tokens the agents wrote per second of their time over the year,
 * tool time included; rounded down, like every stat here. Undefined without
 * output tokens or agent time to divide.
 */
function tokenSpeed(outputTokens: number | null, agentSeconds: number): string | undefined {
  if (outputTokens === null || outputTokens <= 0 || agentSeconds <= 0) return undefined;
  const perSecond = Math.floor(outputTokens / agentSeconds);
  return perSecond < 1 ? "<1 tok/s avg" : `${COMPACT_NUMBER.format(perSecond)} tok/s avg`;
}

function shortDayLabel(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

function agentsCount(n: number): string {
  return `${n.toLocaleString()} agent${n === 1 ? "" : "s"}`;
}

function turnsCount(n: number): string {
  return `${n.toLocaleString()} turn${n === 1 ? "" : "s"}`;
}

function favouriteAgent(favourite: FavouriteThisWeek): string | null {
  return favourite.provider
    ? getAgentProviderLabel(favourite.provider as Parameters<typeof getAgentProviderLabel>[0])
    : null;
}

/** The long form behind the short strip: "Opus 5 on Claude Code, 6 turns in the last 7 days". */
function favouriteTitle(favourite: FavouriteThisWeek): string {
  const agent = favouriteAgent(favourite);
  const turns = `${turnsCount(favourite.turns)} in the last 7 days`;
  return `Favourite this week: ${runtimeModelLabel(favourite.model)}${agent ? ` on ${agent}` : ""}, ${turns}`;
}

export function ActivityGraph({
  activity,
  longestRunSeconds,
  longestRunDate,
  favouriteThisWeek,
  totalTokens,
  outputTokens,
  maxWeeks,
}: ActivityGraphProps) {
  // `new Date()` is fine in component code; the pure transform stays testable
  // because it receives the date explicitly.
  // A light user sees only the weeks since their first run, not a year of empty squares.
  const calendar = useMemo(() => {
    const today = new Date();
    const weeks = activityCalendarWeeks(activity, today);
    return buildActivityCalendar(activity, today, maxWeeks ? Math.min(weeks, maxWeeks) : weeks);
  }, [activity, maxWeeks]);
  const weekCount = calendar.weeks.length;
  // The token totals cover the whole year the API sent, whatever range the grid shows.
  const speed = useMemo(
    () =>
      tokenSpeed(
        outputTokens,
        activity.reduce((sum, d) => sum + d.seconds, 0),
      ),
    [activity, outputTokens],
  );
  const bestDay = calendar.bestDay;
  const [focused, setFocused] = useState<CalendarCell | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  // The legend speaks in today's season colour.
  const legendDate = new Date().toISOString().slice(0, 10);
  const range = useMemo(() => {
    const active = calendar.weeks
      .flat()
      .filter((c) => c.inRange && c.seconds > 0)
      .map((c) => c.seconds);
    return active.length ? { min: Math.min(...active), max: Math.max(...active) } : { min: 0, max: 0 };
  }, [calendar]);

  // Recent weeks matter most; on a narrow screen open the grid at today. The
  // card can narrow after mount (a widget beside it appears), so keep it pinned
  // to today on resize until the user scrolls back through the year. The range
  // can also grow from a light user's few weeks to the full year when activity
  // refreshes; re-pin then too.
  const pinnedToTodayRef = useRef(true);
  // biome-ignore lint/correctness/useExhaustiveDependencies: weekCount changes the grid's width, so the pin is reapplied.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (pinnedToTodayRef.current) el.scrollLeft = el.scrollWidth;
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (pinnedToTodayRef.current) el.scrollLeft = el.scrollWidth;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [weekCount]);

  // Quiet until asked: a hovered or tapped day speaks, otherwise only an empty year says so.
  const readout = focused ? cellSummary(focused) : calendar.bestDay ? "" : "No agent time yet this year";

  return (
    <div className="flex flex-col gap-5">
      {/* Stats sit close together from the left. A phone lays them out in a 3-column grid
          (3 + 2 for the owner; 3 + 1 for a visitor, who has no Tokens), so every column lines up. */}
      <dl className="flex flex-wrap gap-x-10 gap-y-3 phone:grid phone:grid-cols-3 phone:gap-x-4 phone:gap-y-5">
        <Stat
          label="Longest run"
          value={formatAgentTime(longestRunSeconds)}
          sub={longestRunDate ? shortDayLabel(longestRunDate) : undefined}
        />
        <Stat
          label="Best day"
          // Hours, never days: a day of agents side by side can hold more than 24 of them.
          value={formatAgentHours(bestDay?.seconds ?? 0)}
          sub={bestDay ? (fullDaysMultiple(bestDay.seconds) ?? shortDayLabel(bestDay.date)) : undefined}
          info={
            <>
              {/* Neutral voice: the card shows a visitor someone else's day, and Recents passes isOwner false. */}
              <p className="font-medium text-foreground">Every agent's live time on one day</p>
              <p className="mt-1">
                The live time of every agent run that day, added up. Agents run side by side, so one day can hold more
                than 24 hours.
              </p>
              {bestDay && (
                <p className="mt-2 border-t border-border pt-2 tabular-nums">
                  {dayLabel(bestDay.date)} · {formatAgentHours(bestDay.seconds)}
                </p>
              )}
            </>
          }
        />
        {totalTokens !== null && (
          <Stat
            label="Tokens"
            value={COMPACT_NUMBER.format(totalTokens)}
            sub={speed}
            title={`${totalTokens.toLocaleString()} tokens in the last year${speed ? `. Speed: output tokens per second of agent time, tool time included` : ""}`}
            // A title is never announced or shown on touch, so the exact count is spoken too.
            srDetail={` (${totalTokens.toLocaleString()} tokens)`}
          />
        )}
        <Stat
          label="Most at once"
          value={agentsCount(calendar.peakAgents)}
          sub={calendar.peakDay ? shortDayLabel(calendar.peakDay) : undefined}
        />
        <Stat
          label="Favourite"
          value={favouriteThisWeek ? runtimeModelLabel(favouriteThisWeek.model) : "None yet"}
          // The agent reads as its mark before the model and its name under it, in one column.
          icon={favouriteThisWeek?.provider ? <FavouriteAgentMark provider={favouriteThisWeek.provider} /> : undefined}
          sub={favouriteThisWeek ? (favouriteAgent(favouriteThisWeek) ?? undefined) : undefined}
          // The last stat on a phone row: it takes the free column so "Claude Code" stays on one line.
          className="phone:col-span-2"
          title={favouriteThisWeek ? favouriteTitle(favouriteThisWeek) : "No turns in the last 7 days"}
        />
      </dl>

      <div
        ref={scrollRef}
        className="overflow-x-auto pb-1"
        onScroll={(e) => {
          const el = e.currentTarget;
          pinnedToTodayRef.current = el.scrollLeft + el.clientWidth >= el.scrollWidth - 1;
        }}
        // Touch browsers fire pointerleave right after a tap; only a mouse leaving clears the readout.
        onPointerLeave={(e) => {
          if (e.pointerType === "mouse") setFocused(null);
        }}
      >
        {/* Right padding keeps the grid's edge off the card; a caption over the last column
            (wider than the column) hangs from the grid's right edge, so it never adds a scrollbar. */}
        {/* On a phone the weeks share the card's full width: each column is an equal fraction
            and every square stays square, instead of a fixed 12px grid short of the edge. A long
            range (the profile's full year) keeps 12px squares at least and scrolls, as on desktop. */}
        <div
          className="inline-flex flex-col gap-1.5 pr-3 phone:flex phone:w-full phone:min-w-max phone:pr-0"
          style={{ "--weeks": weekCount } as CSSProperties}
        >
          {/* Month labels */}
          <div className="relative h-4" aria-hidden="true">
            {calendar.monthLabels.map((m) => (
              <span
                key={`${m.weekIndex}-${m.label}`}
                className={cn(
                  "absolute text-xs uppercase leading-none tracking-wide text-muted-foreground",
                  // A caption over the last column is wider than it, so it hangs from the
                  // grid's right edge instead of overflowing it, on every screen.
                  m.weekIndex === weekCount - 1
                    ? "right-0 left-auto!"
                    : // A phone column i starts at i × (width + one gap) / weeks.
                      "phone:left-[calc(var(--week)*(100%_+_--spacing(1))/var(--weeks))]!",
                )}
                // 12px cell + 4px gap = 16px per column. Token-driven step, not an
                // arbitrary design value. A phone's columns are fractions of the width instead.
                style={{ left: `${m.weekIndex * 16}px`, "--week": m.weekIndex } as CSSProperties}
              >
                {m.label}
              </span>
            ))}
          </div>

          {/* Week columns. Pointer-enter covers both hover and touch taps. The ring sits on
              a wrapper so it stays fully visible over a faint (low-opacity) square. */}
          <div className="flex gap-1 phone:grid phone:grid-cols-[repeat(var(--weeks),minmax(--spacing(3),1fr))]">
            {calendar.weeks.map((week, wi) => (
              <div key={`week-${wi}-${week[0]?.date ?? wi}`} className="flex flex-col gap-1">
                {week.map((cell) =>
                  cell.inRange ? (
                    <div
                      key={cell.date}
                      role="img"
                      aria-label={cellSummary(cell)}
                      onPointerEnter={() => setFocused(cell)}
                      className={cn(
                        "cn-activity-square size-3 transition-shadow phone:aspect-square phone:h-auto phone:w-full",
                        focused?.date === cell.date && "ring-2 ring-ring ring-offset-1 ring-offset-background",
                      )}
                    >
                      <div
                        className={cn("cn-activity-square size-full", cell.seconds <= 0 && "bg-muted")}
                        style={squareStyle(cell.seconds, cell.date, range.min, range.max)}
                      />
                    </div>
                  ) : (
                    <div
                      key={cell.date}
                      className="cn-activity-square size-3 bg-transparent phone:aspect-square phone:h-auto phone:w-full"
                    />
                  ),
                )}
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* One quiet footer: the Awesomic wordmark signs the card (faded, so a screenshot says where
          it came from), a tapped day's readout follows it, and the legend is pinned right. */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted-foreground">
        <a
          href="https://awesomic.com"
          target="_blank"
          rel="noreferrer"
          className="shrink-0 rounded-xs opacity-40 transition-opacity hover:opacity-80 focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-ring"
        >
          <img src="/awesomic-logo.svg" alt="Awesomic" className="h-3.5 w-auto dark:invert" />
        </a>
        <p aria-live="polite" className="min-w-0 text-foreground">
          {readout}
        </p>
        <div className="ml-auto flex items-center gap-1.5">
          <span>Less</span>
          {[0, 0.25, 0.5, 0.75, 1].map((t) => (
            <div
              key={t}
              title={LEVEL_RANGE[(t === 0 ? 0 : Math.ceil(t * 4)) as ActivityLevel]}
              className={cn("cn-activity-square size-3", t === 0 && "bg-muted")}
              style={t === 0 ? undefined : squareStyle(1 + t, legendDate, 1, 2)}
            />
          ))}
          <span>More</span>
        </div>
      </div>
    </div>
  );
}
