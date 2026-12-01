/**
 * Pure series builders for the Settings -> Usage charts.
 *
 * Recharts reads `dataKey` as a property path, so model names like `gpt-5.4`
 * cannot be keys. Model series use positional keys (`m0`, `m1`, …) and carry the
 * display label separately.
 */

import type { TaskSourceDay, TeamUsageDaily } from "@/api/usage";
import { resolveApp } from "@/lib/connected-app-tools";
import { toDateStr } from "@/utils/date-range";

export interface TaskSourcePoint {
  date: string;
  agentTasks: number;
  humanTasks: number;
  /** Share of tasks done by AI agents, 0-100; null on a day with no tasks. */
  aiSharePct: number | null;
}

export interface TaskSourceTotals {
  agentTasks: number;
  humanTasks: number;
  aiSharePct: number | null;
}

export interface ModelSeries {
  key: string;
  label: string;
}

export type ModelSpendRow = { date: string } & Record<string, number | string>;

export const OTHER_MODELS_LABEL = "Other models";

/** Billed app actions (`composio:call|instant:<toolkit>:<TOOL>`) and connection fees (`composio:connect|connection_fee:<toolkit>`). */
const APP_ACTION_KINDS = new Set(["call", "instant"]);
const APP_CONNECTION_KINDS = new Set(["connect", "connection_fee"]);

/** Shown for an app usage id in a shape this UI does not know: never the raw id. */
const APP_USAGE_FALLBACK_LABEL = "Apps";

/** The app (toolkit) of an app usage id, or null for every other model id. */
export function usageModelAppToolkit(model: string): string | null {
  const [source, , toolkit] = model.split(":");
  return source === "composio" && toolkit ? toolkit : null;
}

/**
 * What a Usage row calls a usage-record `model`: app usage reads
 * "Gmail · fetch emails" / "Gmail · connection" with the app's catalog name
 * (see `useAppIdentities`); an app id in a shape this UI does not know reads
 * "Apps", so the connection partner's id never shows. Every other id is shown as is.
 */
export function formatUsageModel(model: string): string {
  const [source, kind, toolkit, tool, ...rest] = model.split(":");
  if (source !== "composio") return model;
  if (!kind || !toolkit || rest.length > 0) return APP_USAGE_FALLBACK_LABEL;
  const app = resolveApp(toolkit).name;
  if (APP_CONNECTION_KINDS.has(kind) && tool === undefined) return `${app} · connection`;
  if (!APP_ACTION_KINDS.has(kind) || !tool) return APP_USAGE_FALLBACK_LABEL;
  const prefix = `${toolkit.toUpperCase()}_`;
  const action = (tool.toUpperCase().startsWith(prefix) ? tool.slice(prefix.length) : tool)
    .split("_")
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return action ? `${app} · ${action}` : APP_USAGE_FALLBACK_LABEL;
}

/** Mirrors the worker's TASK_SOURCES_MAX_DAYS: the task chart shows at most the latest 90 days. */
export const TASK_CHART_MAX_DAYS = 90;

function aiShare(agentTasks: number, humanTasks: number): number | null {
  const total = agentTasks + humanTasks;
  return total > 0 ? Math.round((agentTasks / total) * 1000) / 10 : null;
}

function eachDay(from: string, to: string, maxDays: number): string[] {
  const days: string[] = [];
  const end = new Date(`${to}T00:00:00`);
  const earliest = new Date(end);
  earliest.setDate(earliest.getDate() - (maxDays - 1));
  const start = new Date(`${from}T00:00:00`);
  const cursor = start < earliest ? earliest : start;
  while (cursor <= end) {
    days.push(toDateStr(cursor));
    cursor.setDate(cursor.getDate() + 1);
  }
  return days;
}

export function buildTaskSourceSeries(raw: TaskSourceDay[], from: string, to: string): TaskSourcePoint[] {
  const byDate = new Map(raw.map((day) => [day.date.slice(0, 10), day]));
  const dates = from && to ? eachDay(from, to, TASK_CHART_MAX_DAYS) : [...byDate.keys()].sort();
  return dates.map((date) => {
    const day = byDate.get(date);
    const agentTasks = day?.agentTasks ?? 0;
    const humanTasks = day?.humanTasks ?? 0;
    return { date, agentTasks, humanTasks, aiSharePct: aiShare(agentTasks, humanTasks) };
  });
}

export function summarizeTaskSources(series: TaskSourcePoint[]): TaskSourceTotals {
  let agentTasks = 0;
  let humanTasks = 0;
  for (const point of series) {
    agentTasks += point.agentTasks;
    humanTasks += point.humanTasks;
  }
  return { agentTasks, humanTasks, aiSharePct: aiShare(agentTasks, humanTasks) };
}

/** Daily spend stacked by the `limit` top models of the period; the rest fold into one "Other models" bar. */
export function buildModelSpendSeries(
  days: TeamUsageDaily[],
  limit = 5,
): { series: ModelSeries[]; rows: ModelSpendRow[] } {
  const totals = new Map<string, number>();
  for (const day of days) {
    for (const model of day.models) totals.set(model.model, (totals.get(model.model) ?? 0) + model.spendUsd);
  }
  const ranked = [...totals.entries()].filter(([, spend]) => spend > 0).sort((a, b) => b[1] - a[1]);
  const top = ranked.slice(0, limit).map(([model]) => model);
  const hasOther = ranked.length > limit;
  const series: ModelSeries[] = top.map((model, index) => ({ key: `m${index}`, label: formatUsageModel(model) }));
  if (hasOther) series.push({ key: "other", label: OTHER_MODELS_LABEL });
  const keyByModel = new Map(top.map((model, index) => [model, `m${index}`]));

  const rows = days.map((day) => {
    const row: ModelSpendRow = { date: day.date.slice(0, 10) };
    for (const s of series) row[s.key] = 0;
    for (const model of day.models) {
      const key = keyByModel.get(model.model) ?? (hasOther ? "other" : null);
      if (key) row[key] = Math.round(((row[key] as number) + model.spendUsd) * 100) / 100;
    }
    return row;
  });
  return { series, rows };
}
