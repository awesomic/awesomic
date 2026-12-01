import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { ActivityGraph, ActivityStreak, dayAlpha, seasonColor } from "../ActivityGraph";

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

describe("ActivityGraph", () => {
  test("shows agent time stats, the best day and per-day labels in human units", () => {
    const html = renderToString(
      <ActivityGraph
        activity={[
          { date: daysAgo(3), seconds: 5 * 3_600 },
          { date: daysAgo(2), seconds: 90 },
        ]}
        longestRunSeconds={4 * 3_600}
        longestRunDate={null}
        favouriteThisWeek={null}
        totalTokens={null}
        outputTokens={null}
        isOwner={false}
      />,
    );
    expect(html).toContain("Best day");
    expect(html).toContain("5 hours");
    expect(html).toContain("Longest run");
    expect(html).toContain("4 hours");
    // Active days moved to the header, beside the streak.
    expect(html).not.toContain("Active days");
    // No standing hint sentence: the footer stays quiet until a day is tapped.
    expect(html).not.toContain("Best day was");
    expect(html).toContain("1 minute of agent time");
    // Legend squares are relative to the user's own days.
    expect(html).toContain("Near your busiest day");
    expect(html).not.toContain("Long runs light up the grid");
    // A visitor's screenshot still carries the Awesomic wordmark.
    expect(html).toContain('href="https://awesomic.com"');
    expect(html).toContain('src="/awesomic-logo.svg"');
  });

  test("shows the most agents at once without a weekly subtitle, the year's tokens and this week's favourite model", () => {
    const activity = [
      { date: daysAgo(20), seconds: 600, peakAgents: 5 },
      { date: daysAgo(1), seconds: 600, peakAgents: 3 },
    ];
    const html = renderToString(
      <ActivityGraph
        activity={activity}
        longestRunSeconds={600}
        longestRunDate={null}
        favouriteThisWeek={{ model: "claude-opus-5", provider: "claude", turns: 6 }}
        totalTokens={48_213_000}
        outputTokens={null}
        isOwner={false}
      />,
    );
    expect(html).toContain("Most at once");
    expect(html).toContain("5 agents");
    expect(html).not.toContain("3 this week");
    expect(html).toContain("Tokens");
    expect(html).toContain("48.2M");
    expect(html).toContain("48,213,000 tokens in the last year");
    // A title is silent on screen readers and touch, so the exact count is spoken too.
    expect(html).toContain('<span class="sr-only"> (48,213,000 tokens)</span>');
    expect(html).toContain("Favourite");
    expect(html).toContain("Opus 5");
    // The agent is a logo before the model and its name on the line under it, in one column.
    expect(html).toContain(">Claude Code</span>");
    // Most at once names the day it happened.
    expect(html).toContain(
      new Date(`${daysAgo(20)}T00:00:00Z`).toLocaleDateString(undefined, {
        weekday: "short",
        month: "short",
        day: "numeric",
        timeZone: "UTC",
      }),
    );
    expect(html).toContain('<circle cx="124" cy="124" r="124" fill="#D97757"');
    expect(html).toContain("Favourite this week: Opus 5 on Claude Code, 6 turns in the last 7 days");
    expect(html).not.toContain("claude-opus-5");

    const empty = renderToString(
      <ActivityGraph
        activity={activity}
        longestRunSeconds={600}
        longestRunDate={null}
        favouriteThisWeek={null}
        totalTokens={null}
        outputTokens={null}
        isOwner={false}
      />,
    );
    expect(empty).toContain("None yet");
    expect(empty).toContain("No turns in the last 7 days");
    // A wide card keeps one strip; a phone gets an even 3 × 2 grid, not ragged wrapped rows.
    expect(html).toContain("flex flex-wrap gap-x-10 gap-y-3 phone:grid phone:grid-cols-3");
  });

  test("colours an active day by its month's hue and its intensity by opacity", () => {
    const html = renderToString(
      <ActivityGraph
        activity={[
          { date: daysAgo(3), seconds: 5 * 3_600 },
          { date: daysAgo(2), seconds: 90 },
        ]}
        longestRunSeconds={0}
        longestRunDate={null}
        favouriteThisWeek={null}
        totalTokens={null}
        outputTokens={null}
        isOwner={false}
      />,
    );
    // The labelled day's wrapper (ring) plus the coloured square inside, with its style.
    const square = (day: string) => {
      const at = html.indexOf(`${day}"`);
      if (at < 0) return "";
      return html.slice(at, html.indexOf("</div>", at));
    };
    const label = (d: Date) =>
      d.toLocaleDateString(undefined, {
        weekday: "short",
        month: "short",
        day: "numeric",
        year: "numeric",
        timeZone: "UTC",
      });
    // The busiest day is full colour, the lightest a faint tint of its season, never grey.
    const long = square(label(new Date(Date.now() - 3 * 86_400_000)));
    const short = square(label(new Date(Date.now() - 2 * 86_400_000)));
    expect(long).toMatch(/background-color:rgb\(\d+ \d+ \d+ \/ 1\.000\)/);
    expect(short).toMatch(/background-color:rgb\(\d+ \d+ \d+ \/ 0\.140\)/);
    // The corner radius comes from the style's activity-square marker (squares on Mira, soft on Maia).
    expect(long).toContain("cn-activity-square");
  });

  test("opacity is linear between the lightest and busiest day; colours follow the seasons", () => {
    expect(dayAlpha(0, 10, 110)).toBe(0);
    expect(dayAlpha(10, 10, 110)).toBeCloseTo(0.14);
    expect(dayAlpha(60, 10, 110)).toBeCloseTo(0.57);
    expect(dayAlpha(110, 10, 110)).toBe(1);
    expect(dayAlpha(5, 5, 5)).toBe(1);
    const rgb = (d: string) => seasonColor(d).split(" ").map(Number);
    const [wr, , wb] = rgb("2026-01-15");
    expect(wb).toBeGreaterThan(wr); // winter: blue
    const [sr, sg] = rgb("2026-04-10");
    expect(sg).toBeGreaterThan(sr); // spring: green
    const [ur, , ub] = rgb("2026-07-20");
    expect(ur).toBeGreaterThan(ub + 100); // summer: orange/red
    const [ar, ag, ab] = rgb("2026-10-01");
    expect(ar).toBeGreaterThan(ab + 100); // autumn: gold
    expect(ag).toBeGreaterThan(100);
    // Neighbouring days blend, no monthly jumps.
    expect(seasonColor("2026-05-31")).not.toBe(seasonColor("2026-06-01"));
  });

  test("an empty profile says so instead of inventing a best day", () => {
    const html = renderToString(
      <ActivityGraph
        activity={[]}
        longestRunSeconds={0}
        longestRunDate={null}
        favouriteThisWeek={null}
        totalTokens={null}
        outputTokens={null}
        isOwner
      />,
    );
    expect(html).toContain("No agent time yet this year");
    // No token total (a visitor, or an older worker): no Tokens stat at all.
    expect(html).not.toContain("Tokens");
    expect(html).toContain("0 seconds");
    // The card carries no tip text, for the owner either.
    expect(html).not.toContain("Long runs light up the grid");
    expect(html).toContain('href="https://awesomic.com"');
  });

  test("a light user sees only their recent weeks; a long-time user keeps the year", () => {
    // Every day slot is either a labelled in-range square or a blank trailing one.
    const daySlots = (html: string) =>
      (html.match(/role="img"/g)?.length ?? 0) + (html.match(/bg-transparent/g)?.length ?? 0);
    const graph = (activity: { date: string; seconds: number }[]) =>
      renderToString(
        <ActivityGraph
          activity={activity}
          longestRunSeconds={0}
          longestRunDate={null}
          favouriteThisWeek={null}
          totalTokens={null}
          outputTokens={null}
          isOwner={false}
        />,
      );

    expect(daySlots(graph([{ date: daysAgo(1), seconds: 600 }]))).toBe(4 * 7);
    expect(daySlots(graph([{ date: daysAgo(400), seconds: 600 }]))).toBe(53 * 7);
    // A small card caps the year; a light user's short range stays as it is.
    const capped = (activity: { date: string; seconds: number }[]) =>
      renderToString(
        <ActivityGraph
          activity={activity}
          longestRunSeconds={0}
          longestRunDate={null}
          favouriteThisWeek={null}
          totalTokens={null}
          outputTokens={null}
          isOwner={false}
          maxWeeks={17}
        />,
      );
    expect(daySlots(capped([{ date: daysAgo(400), seconds: 600 }]))).toBe(17 * 7);
    expect(daySlots(capped([{ date: daysAgo(1), seconds: 600 }]))).toBe(4 * 7);
  });
});

describe("ActivityGraph v2 stats", () => {
  test("best day reads in hours, never days, with how many full days it holds and an (i)", () => {
    const html = renderToString(
      <ActivityGraph
        activity={[{ date: daysAgo(2), seconds: 105 * 3_600, peakAgents: 13 }]}
        longestRunSeconds={15 * 3_600}
        longestRunDate={daysAgo(5)}
        favouriteThisWeek={null}
        totalTokens={null}
        outputTokens={null}
        isOwner={false}
      />,
    );
    expect(html).toContain("105 hours");
    expect(html).not.toContain("4.3 days");
    expect(html).toContain("4.3× a full day");
    expect(html).toContain('aria-label="About best day"');
    // Longest run names the day it started.
    expect(html).toContain(
      new Date(`${daysAgo(5)}T00:00:00Z`).toLocaleDateString(undefined, {
        weekday: "short",
        month: "short",
        day: "numeric",
        timeZone: "UTC",
      }),
    );
  });

  test("a best day of a full day or less names its date instead of a multiple", () => {
    const html = renderToString(
      <ActivityGraph
        activity={[{ date: daysAgo(4), seconds: 26 * 3_600 }]}
        longestRunSeconds={0}
        longestRunDate={null}
        favouriteThisWeek={null}
        totalTokens={null}
        outputTokens={null}
        isOwner={false}
      />,
    );
    // 26 hours is 1.08 days, which rounds down to 1.0: no "1× a full day".
    expect(html).toContain("26 hours");
    expect(html).not.toContain("× a full day");
    expect(html).toContain(
      new Date(`${daysAgo(4)}T00:00:00Z`).toLocaleDateString(undefined, {
        weekday: "short",
        month: "short",
        day: "numeric",
        timeZone: "UTC",
      }),
    );
  });

  test("token speed is output tokens per second of the year's agent time, owner data only", () => {
    const activity = [
      { date: daysAgo(3), seconds: 10_000 },
      { date: daysAgo(1), seconds: 30_000 },
    ];
    const graph = (outputTokens: number | null) =>
      renderToString(
        <ActivityGraph
          activity={activity}
          longestRunSeconds={0}
          longestRunDate={null}
          favouriteThisWeek={null}
          totalTokens={9_000_000}
          outputTokens={outputTokens}
          isOwner={false}
        />,
      );
    // 1,520,000 output tokens over 40,000 agent seconds.
    expect(graph(1_520_000)).toContain("38 tok/s avg");
    // No output total (an older worker): the token count stays, the speed does not.
    expect(graph(null)).not.toContain("tok/s");
    expect(graph(0)).not.toContain("tok/s");
    // Rounded down like every stat: 1,539,999 / 40,000 is 38.49…, and a crawl never claims 1.
    expect(graph(1_539_999)).toContain("38 tok/s avg");
    expect(graph(20_000)).toContain("&lt;1 tok/s avg");
  });
});

describe("ActivityStreak", () => {
  test("shows the days in a row with agent time", () => {
    const html = renderToString(
      <ActivityStreak
        activity={[
          { date: daysAgo(0), seconds: 60 },
          { date: daysAgo(1), seconds: 60 },
          { date: daysAgo(2), seconds: 60 },
          { date: daysAgo(4), seconds: 60 },
        ]}
      />,
    );
    expect(html).toContain("3<!-- --> day streak");
    // Active days sit beside the streak; the best streak is in its title.
    expect(html).toContain("4 active days");
    expect(html).toContain('title="Best streak: 3 days"');
  });

  test("counts active days only in the weeks the grid shows", () => {
    const activity = [
      { date: daysAgo(0), seconds: 60 },
      { date: daysAgo(60), seconds: 60 },
    ];
    expect(renderToString(<ActivityStreak activity={activity} />)).toContain("2 active days");
    // A small card (Recents) caps the grid; the header counts the same weeks.
    expect(renderToString(<ActivityStreak activity={activity} maxWeeks={4} />)).toContain("1 active day<");
  });

  test("without a streak shows only the active days, and nothing for a user with none", () => {
    const html = renderToString(<ActivityStreak activity={[{ date: daysAgo(3), seconds: 60 }]} />);
    expect(html).not.toContain("streak");
    expect(html).toContain("1 active day");
    expect(renderToString(<ActivityStreak activity={[]} />)).toBe("");
  });
});
