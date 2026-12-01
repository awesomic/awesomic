import { describe, expect, test } from "bun:test";
import {
  type AgentRun,
  agentActivityByDay,
  favouriteThisWeek,
  longestRun,
  peakAgentsByDay,
} from "../agent-activity-stats.ts";

const at = (iso: string) => Date.parse(iso);
const HOUR = 3_600_000;
const run = (
  start: string,
  hours: number | null,
  model: string | null = null,
  provider: string | null = null,
): AgentRun => ({
  startedAt: at(start),
  endedAt: hours === null ? null : at(start) + hours * HOUR,
  model,
  provider,
});

describe("longestRun", () => {
  test("is the single longest run, not a total, with the day it started; prompts never answered count nothing", () => {
    expect(
      longestRun([
        run("2026-10-02T10:00:00Z", 0.5),
        run("2026-10-01T10:00:00Z", 2),
        run("2026-10-03T10:00:00Z", null),
        run("2026-10-04T10:00:00Z", 2), // a tie: the earlier run keeps the day
      ]),
    ).toEqual({ seconds: 2 * 3600, date: "2026-10-01" });
    expect(longestRun([])).toEqual({ seconds: 0, date: null });
  });
});

describe("peakAgentsByDay", () => {
  test("counts overlapping runs with a sweep; back-to-back runs do not overlap", () => {
    const peaks = peakAgentsByDay([
      run("2026-10-01T10:00:00Z", 2), // 10-12
      run("2026-10-01T11:00:00Z", 2), // 11-13, overlaps the first
      run("2026-10-01T11:30:00Z", 0.25), // 11:30-11:45, three at once
      run("2026-10-01T13:00:00Z", 1), // starts as the second ends
      run("2026-10-02T09:00:00Z", 1),
    ]);
    expect(peaks.get("2026-10-01")).toBe(3);
    expect(peaks.get("2026-10-02")).toBe(1);
  });

  test("a run going over midnight counts on every day it touched", () => {
    const peaks = peakAgentsByDay([run("2026-10-01T22:00:00Z", 28), run("2026-10-02T12:00:00Z", 1)]);
    expect(peaks.get("2026-10-01")).toBe(1);
    expect(peaks.get("2026-10-02")).toBe(2);
    expect(peaks.get("2026-10-03")).toBe(1);
  });

  test("unanswered and zero-length runs are never running", () => {
    const peaks = peakAgentsByDay([
      run("2026-10-01T10:00:00Z", null),
      run("2026-10-01T10:00:00Z", 0),
      run("2026-10-01T10:00:00Z", 1),
    ]);
    expect(peaks.get("2026-10-01")).toBe(1);
  });
});

describe("agentActivityByDay", () => {
  test("splits a run at UTC midnight and carries each day's peak", () => {
    expect(agentActivityByDay([run("2026-10-01T23:30:00Z", 2), run("2026-10-02T00:30:00Z", 0.5)])).toEqual([
      { date: "2026-10-01", seconds: 30 * 60, peakAgents: 1 },
      { date: "2026-10-02", seconds: 120 * 60, peakAgents: 2 },
    ]);
  });

  test("a run ending exactly at midnight adds no empty next day", () => {
    expect(agentActivityByDay([run("2026-10-01T23:00:00Z", 1)])).toEqual([
      { date: "2026-10-01", seconds: 3600, peakAgents: 1 },
    ]);
  });
});

describe("favouriteThisWeek", () => {
  const now = at("2026-10-15T12:00:00Z");

  test("is the model with the most turns in the last seven days, with the agent it ran on most", () => {
    expect(
      favouriteThisWeek(
        [
          run("2026-10-14T10:00:00Z", 1, "claude-opus-5", "claude"),
          run("2026-10-13T10:00:00Z", null, "claude-opus-5", "cursor"),
          run("2026-10-12T10:00:00Z", 1, "claude-opus-5", "claude"),
          run("2026-10-14T11:00:00Z", 1, "gpt-5.6-terra", "codex"),
          // Older than a week: not counted, even though it would win.
          ...Array.from({ length: 5 }, () => run("2026-10-01T10:00:00Z", 1, "gpt-5.6-terra", "codex")),
        ],
        now,
      ),
    ).toEqual({ model: "claude-opus-5", provider: "claude", turns: 3 });
  });

  test("a tie goes to the model used most recently", () => {
    expect(
      favouriteThisWeek(
        [run("2026-10-10T10:00:00Z", 1, "a", "claude"), run("2026-10-14T10:00:00Z", 1, "b", "codex")],
        now,
      ),
    ).toEqual({ model: "b", provider: "codex", turns: 1 });
  });

  test("no recorded model this week is an empty state, not a guess", () => {
    expect(favouriteThisWeek([run("2026-10-14T10:00:00Z", 1)], now)).toBeNull();
    expect(favouriteThisWeek([], now)).toBeNull();
  });
});
