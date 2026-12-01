import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";

import type { TeamUsageResponse } from "../../api/usage";
import { rememberAppIdentities } from "../../lib/connected-app-tools";

const { MetricGrid, UsageModelName } = await import("../UsageSettingsPage");

describe("Usage page app rows", () => {
  test("an app's usage row shows the app's logo beside its name", () => {
    rememberAppIdentities([
      { toolkit: "hackernews", name: "Hacker News", logoUrl: "https://logos.example.test/hackernews.svg" },
    ]);
    const html = renderToString(<UsageModelName model="composio:call:hackernews:HACKERNEWS_GET_TOP_STORIES" />);
    expect(html).toContain('src="https://logos.example.test/hackernews.svg"');
    expect(html).toContain("Hacker News · get top stories");
  });

  test("an app the directory does not know yet shows its initials, never an empty plate", () => {
    const html = renderToString(<UsageModelName model="composio:connect:linear" />);
    expect(html).not.toContain("<img");
    expect(html).toContain(">L</span>");
    expect(html).toContain("connection");
  });

  test("a model row has no logo", () => {
    const html = renderToString(<UsageModelName model="claude-opus-5-5" />);
    expect(html).not.toContain("<img");
    expect(html).toContain("claude-opus-5-5");
  });

  test("the summary cards read as cost, not credit spend", () => {
    const spend = {
      totalSpendUsd: 1.5,
      tokenSpendUsd: 1,
      imageGenSpendUsd: 0.25,
      videoGenSpendUsd: 0,
      connectorUsageSpendUsd: 0.05,
      otherSpendUsd: 0.2,
    };
    const usage = {
      totals: { ...spend, totalRecords: 4, runCount: 3, imageGenCount: 1, videoGenCount: 0 },
      me: { userId: "u1", email: "me@example.test", name: null, spendUsd: 1.5, spendPct: 100, runCount: 3 },
    } as unknown as TeamUsageResponse;
    const html = renderToString(<MetricGrid usage={usage} />);
    const labels = [...html.matchAll(/<p class="text-xs text-muted-foreground">([^<]+)<\/p>/g)].map(
      (match) => match[1],
    );
    expect(labels).toEqual(["Team cost", "AI cost", "Media cost", "Apps cost", "Other cost", "My cost", "Runs"]);
    expect(html).not.toMatch(/credit/i);
  });
});
