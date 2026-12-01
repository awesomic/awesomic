import { describe, expect, it } from "bun:test";
import type { TeamUsageDaily } from "@/api/usage";
import {
  buildModelSpendSeries,
  buildTaskSourceSeries,
  formatUsageModel,
  OTHER_MODELS_LABEL,
  summarizeTaskSources,
  TASK_CHART_MAX_DAYS,
} from "../usage-charts";

function day(date: string, models: Array<[string, number]>): TeamUsageDaily {
  return {
    date,
    totalSpendUsd: 0,
    tokenSpendUsd: 0,
    imageGenSpendUsd: 0,
    videoGenSpendUsd: 0,
    connectorUsageSpendUsd: 0,
    otherSpendUsd: 0,
    totalRecords: 0,
    models: models.map(([model, spendUsd]) => ({ model, spendUsd })),
  };
}

describe("buildTaskSourceSeries", () => {
  it("fills empty days and computes the AI share per day", () => {
    const series = buildTaskSourceSeries(
      [
        { date: "2026-06-01", agentTasks: 3, humanTasks: 1 },
        { date: "2026-06-03T00:00:00.000Z", agentTasks: 0, humanTasks: 2 },
      ],
      "2026-06-01",
      "2026-06-03",
    );

    expect(series).toEqual([
      { date: "2026-06-01", agentTasks: 3, humanTasks: 1, aiSharePct: 75 },
      { date: "2026-06-02", agentTasks: 0, humanTasks: 0, aiSharePct: null },
      { date: "2026-06-03", agentTasks: 0, humanTasks: 2, aiSharePct: 0 },
    ]);
  });

  it("charts at most the latest 90 days of a wider window", () => {
    const series = buildTaskSourceSeries([], "2016-01-01", "2026-06-30");
    expect(series).toHaveLength(TASK_CHART_MAX_DAYS);
    expect(series[0]?.date).toBe("2026-04-02");
    expect(series.at(-1)?.date).toBe("2026-06-30");
  });

  it("summarizes the period share and leaves it null when nothing happened", () => {
    const series = buildTaskSourceSeries(
      [{ date: "2026-06-01", agentTasks: 2, humanTasks: 1 }],
      "2026-06-01",
      "2026-06-02",
    );
    expect(summarizeTaskSources(series)).toEqual({ agentTasks: 2, humanTasks: 1, aiSharePct: 66.7 });
    expect(summarizeTaskSources([])).toEqual({ agentTasks: 0, humanTasks: 0, aiSharePct: null });
  });
});

describe("buildModelSpendSeries", () => {
  it("keeps the top models by period spend and folds the rest into one bar", () => {
    const { series, rows } = buildModelSpendSeries(
      [
        day("2026-06-01", [
          ["gpt-5.4", 4],
          ["claude-opus-4-8", 10],
          ["tiny", 1],
        ]),
        day("2026-06-02", [
          ["gpt-5.4", 3],
          ["other-small", 0.5],
        ]),
      ],
      2,
    );

    expect(series).toEqual([
      { key: "m0", label: "claude-opus-4-8" },
      { key: "m1", label: "gpt-5.4" },
      { key: "other", label: OTHER_MODELS_LABEL },
    ]);
    expect(rows).toEqual([
      { date: "2026-06-01", m0: 10, m1: 4, other: 1 },
      { date: "2026-06-02", m0: 0, m1: 3, other: 0.5 },
    ]);
  });

  it("omits the other bar when every model fits", () => {
    const { series } = buildModelSpendSeries([day("2026-06-01", [["gpt-5.4", 1]])], 5);
    expect(series).toEqual([{ key: "m0", label: "gpt-5.4" }]);
  });
});

describe("formatUsageModel", () => {
  it("names billed app actions and connection fees by app and action", () => {
    expect(formatUsageModel("composio:call:gmail:GMAIL_FETCH_EMAILS")).toBe("Gmail · fetch emails");
    expect(formatUsageModel("composio:instant:exa:EXA_SEARCH")).toBe("Exa · search");
    expect(formatUsageModel("composio:call:slack:SEND_MESSAGE")).toBe("Slack · send message");
    expect(formatUsageModel("composio:connection_fee:gmail")).toBe("Gmail · connection");
    expect(formatUsageModel("composio:connect:gmail")).toBe("Gmail · connection");
  });

  it("leaves model ids as they are and never shows an unknown app id raw", () => {
    expect(formatUsageModel("claude-opus-4-8")).toBe("claude-opus-4-8");
    expect(formatUsageModel("cursor/composer-2.5")).toBe("cursor/composer-2.5");
    for (const id of [
      "composio:call:gmail",
      "composio:call:gmail:GMAIL_",
      "composio:connect:gmail:extra",
      "composio:refund:gmail:GMAIL_FETCH_EMAILS",
      "composio:call:gmail:GMAIL_FETCH_EMAILS:v2",
      "composio:",
    ]) {
      expect(formatUsageModel(id)).toBe("Apps");
    }
  });

  it("labels app series in the by-model chart while keeping their keys", () => {
    const { series, rows } = buildModelSpendSeries([
      day("2026-06-01", [["composio:call:gmail:GMAIL_FETCH_EMAILS", 1]]),
    ]);
    expect(series).toEqual([{ key: "m0", label: "Gmail · fetch emails" }]);
    expect(rows).toEqual([{ date: "2026-06-01", m0: 1 }]);
  });
});
