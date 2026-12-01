/**
 * Pure formatting helpers for the Scheduled Runs surface.
 *
 * Recurrence is the discriminated union the backend persists; this module
 * turns it (and execution token/cost numbers) into human strings. Kept pure
 * and free of React so it's trivially unit-testable (AGENTS.md TDD).
 *
 * Day convention: 0 = Sunday … 6 = Saturday (matches the backend).
 */

import { formatContextTokenCount } from "./context-window-stats";
import { formatLocalClock } from "./local-time";
import { formatRelativeDate } from "./relative-date";

export type Recurrence =
  | { kind: "once"; runAt: string }
  | { kind: "interval"; everyMinutes: number }
  | { kind: "daily"; hour: number; minute: number }
  | { kind: "weekly"; days: number[]; hour: number; minute: number }
  | { kind: "monthly"; day: number; hour: number; minute: number }
  | { kind: "cron"; expression: string };

const WEEKDAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

const usdFormatter = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 4,
  maximumFractionDigits: 4,
});

function pad2(value: number): string {
  return String(Math.max(0, Math.floor(value))).padStart(2, "0");
}

function timeLabel(hour: number, minute: number): string {
  return `${pad2(hour)}:${pad2(minute)}`;
}

function intervalLabel(everyMinutes: number): string {
  const minutes = Math.max(1, Math.round(everyMinutes));
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return hours === 1 ? "Every hour" : `Every ${hours} hours`;
  }
  return minutes === 1 ? "Every minute" : `Every ${minutes} minutes`;
}

function weeklyLabel(days: number[], hour: number, minute: number): string {
  const unique = [...new Set(days)].filter((day) => day >= 0 && day <= 6).sort((a, b) => a - b);
  if (unique.length === 0) return "—";
  const time = timeLabel(hour, minute);
  if (unique.length === 7) return `Every day at ${time}`;
  const isWeekdays = unique.length === 5 && unique.every((day) => day >= 1 && day <= 5);
  if (isWeekdays) return `Weekdays at ${time}`;
  const isWeekends = unique.length === 2 && unique.includes(0) && unique.includes(6);
  if (isWeekends) return `Weekends at ${time}`;
  // Render Monday-first so "Mon, Wed, Fri" reads in week order, not Sunday-first.
  const ordered = [...unique].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
  const labels = ordered.map((day) => WEEKDAY_LABELS[day]).filter(Boolean);
  return `${labels.join(", ")} at ${time}`;
}

export function recurrenceToHuman(recurrence: Recurrence): string {
  switch (recurrence.kind) {
    case "once":
      return `Once on ${formatNextRun(recurrence.runAt)}`;
    case "interval":
      return intervalLabel(recurrence.everyMinutes);
    case "daily":
      return `Every day at ${timeLabel(recurrence.hour, recurrence.minute)}`;
    case "weekly":
      return weeklyLabel(recurrence.days, recurrence.hour, recurrence.minute);
    case "monthly":
      return `Monthly on day ${recurrence.day} at ${timeLabel(recurrence.hour, recurrence.minute)}`;
    case "cron":
      return `Cron: ${recurrence.expression}`;
    default: {
      const _never: never = recurrence;
      return String(_never);
    }
  }
}

export function formatNextRun(iso: string | null): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "—";
  return new Date(ms).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function sameLocalDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function shortLocalDay(date: Date): string {
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** Phone label for a run or the next fire: "5:30 PM" on `now`'s day, else "Nov 18, 5:30 PM". */
export function formatScheduleMoment(iso: string | null, now: Date = new Date()): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "—";
  const clock = formatLocalClock(date);
  return sameLocalDay(date, now) ? clock : `${shortLocalDay(date)}, ${clock}`;
}

/** Phone label for a schedule's next run: "5:30 PM" on `now`'s day, else only the day, "Nov 18". */
export function formatScheduleDay(iso: string | null, now: Date = new Date()): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "—";
  return sameLocalDay(date, now) ? formatLocalClock(date) : shortLocalDay(date);
}

const RUN_AGE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * How long ago a run fired ("5m ago" … "6d ago"), shown next to its date. Null from a week on,
 * where the relative label itself falls back to the date and would only repeat it.
 */
export function formatRunAge(iso: string): string | null {
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then) || Date.now() - then >= RUN_AGE_WINDOW_MS) return null;
  return formatRelativeDate(iso);
}

/** Statuses whose run has finished, so its token and cost numbers are final. */
const SETTLED_EXECUTION_STATUSES: ReadonlySet<string> = new Set(["succeeded", "failed", "skipped"]);

export function formatExecutionTokens(execution: { inputTokens: number; outputTokens: number }): string {
  return `${formatContextTokenCount(execution.inputTokens)} in · ${formatContextTokenCount(execution.outputTokens)} out`;
}

/**
 * One run's cost. A run still pending, queued or running has no final number yet ("—");
 * reconciled Cursor spend is not attributable to a run, so it never reads as a zero-dollar cost.
 */
export function formatExecutionCost(execution: {
  status: string;
  costUsd: number;
  costAttribution?: "globally_reconciled" | null | undefined;
}): string {
  if (execution.costAttribution === "globally_reconciled") return "Not attributable";
  if (!SETTLED_EXECUTION_STATUSES.has(execution.status)) return "—";
  return usdFormatter.format(Math.max(0, execution.costUsd));
}

export function formatModelEffort(input: {
  model?: string | null | undefined;
  reasoningEffort?: string | null | undefined;
}): string {
  const model = input.model?.trim() || "Unknown model";
  return input.reasoningEffort ? `${model} · ${input.reasoningEffort}` : model;
}

/** The model a run actually used: the effective model when routing changed it, else the requested one. */
export function formatExecutionModel(input: {
  model?: string | null | undefined;
  effectiveModel?: string | null | undefined;
}): string {
  return (input.effectiveModel ?? input.model)?.trim() || "Unknown model";
}

/** Effort and the provider that served the run, shown under the model: "high · via cursor". */
export function formatExecutionRouteDetail(input: {
  reasoningEffort?: string | null | undefined;
  effectiveProvider?: string | null | undefined;
}): string {
  const parts = [input.reasoningEffort, input.effectiveProvider ? `via ${input.effectiveProvider}` : null];
  return parts.filter(Boolean).join(" · ");
}

export function formatExecutionLog(
  execution: {
    model?: string | null | undefined;
    reasoningEffort?: string | null | undefined;
    error?: string | null | undefined;
    requestedProvider?: string | null | undefined;
    requestedModel?: string | null | undefined;
    effectiveProvider?: string | null | undefined;
    effectiveModel?: string | null | undefined;
    costAttribution?: "globally_reconciled" | null | undefined;
  },
  schedule?: { model?: string | null; reasoningEffort?: string | null; prompt?: string | null },
): string {
  const lines = [
    `Model: ${formatModelEffort({
      model: execution.model ?? schedule?.model ?? null,
      reasoningEffort: execution.reasoningEffort ?? schedule?.reasoningEffort ?? null,
    })}`,
  ];
  if (execution.requestedProvider || execution.requestedModel) {
    lines.push(
      `Requested: ${execution.requestedModel ?? "Unknown model"} via ${execution.requestedProvider ?? "Unknown provider"}`,
    );
  }
  if (execution.effectiveProvider || execution.effectiveModel) {
    lines.push(
      `Effective: ${execution.effectiveModel ?? "Unknown model"} via ${execution.effectiveProvider ?? "Unknown provider"}`,
    );
  }
  if (execution.costAttribution === "globally_reconciled") {
    lines.push("Cost: Globally reconciled / not attributable");
  }
  if (execution.error) lines.push("", `Error: ${execution.error}`);
  if (schedule?.prompt) lines.push("", "Prompt:", schedule.prompt);
  return lines.join("\n");
}
