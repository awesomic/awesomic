import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ProviderSubscriptionAccountUsage } from "../../../api/provider-subscriptions";
import { ProviderAccountUsage, ProviderRemainingUsageLine, usageWindowLabel } from "../ProviderAccountUsage";

const usage: ProviderSubscriptionAccountUsage = {
  accountId: "account-1",
  windows: {
    "24h": {
      turns: 2,
      inputTokens: 12_400,
      outputTokens: 800,
      models: ["claude-opus-4-1", "claude-sonnet-4-5"],
      lastUsedAt: "2026-08-03T11:00:00.000Z",
      studioCreditsSavedUsd: 1.25,
    },
    "7d": {
      turns: 8,
      inputTokens: 44_000,
      outputTokens: 3_000,
      models: ["claude-sonnet-4-5"],
      lastUsedAt: "2026-08-03T11:00:00.000Z",
      studioCreditsSavedUsd: 5.5,
    },
    "30d": {
      turns: 20,
      inputTokens: 100_000,
      outputTokens: 7_000,
      models: ["claude-sonnet-4-5"],
      lastUsedAt: "2026-08-03T11:00:00.000Z",
      studioCreditsSavedUsd: 14.75,
    },
  },
};

describe("ProviderAccountUsage", () => {
  test("renders compact fixed-window usage and the saving headline", () => {
    const html = renderToStaticMarkup(
      <ProviderAccountUsage connectionKind="subscription" accountId="account-1" usage={usage} />,
    );

    expect(html).toContain("saved · 30d");
    expect(html).toContain("$14.75");
    expect(html).toContain("24h");
    expect(html).toContain("7d");
    expect(html).toContain("30d");
    expect(html).toContain("20 turns");
    expect(html).toContain("107K tokens");
    expect(html).toContain("claude-sonnet-4-5");
  });

  test("renders an honest zero state without inventing recent use", () => {
    const zero = structuredClone(usage);
    for (const window of Object.values(zero.windows)) {
      window.turns = 0;
      window.inputTokens = 0;
      window.outputTokens = 0;
      window.models = [];
      window.lastUsedAt = null;
      window.studioCreditsSavedUsd = 0;
    }

    const html = renderToStaticMarkup(
      <ProviderAccountUsage connectionKind="subscription" accountId="account-1" usage={zero} />,
    );

    expect(html).toContain("$0.00");
    expect(html).toContain("0 turns");
    expect(html).toContain("0 tokens");
    expect(html).toContain("No models used");
    expect(html).toContain("No recent use");
  });

  test("renders a restrained unavailable state and nothing for a missing account record", () => {
    expect(
      renderToStaticMarkup(<ProviderAccountUsage connectionKind="subscription" accountId="account-1" usage={null} />),
    ).toBe("");
    expect(
      renderToStaticMarkup(
        <ProviderAccountUsage connectionKind="subscription" accountId="account-1" usage={null} unavailable />,
      ),
    ).toContain("Personal-account usage is unavailable right now");
  });

  test("renders the primary Codex window when secondary is absent", () => {
    const nowMs = 1_800_000_000_000;
    const html = renderToStaticMarkup(
      <ProviderRemainingUsageLine
        nowMs={nowMs}
        remaining={{
          accountId: "account-1",
          provider: "codex",
          availability: "available",
          primary: { usedPercent: 23, windowDurationMins: 300, resetsAt: 1_800_011_520 },
          secondary: null,
          observedAt: null,
        }}
      />,
    );
    expect(html).toContain("5-hour · 23% used · resets in 3h 12m");
    expect(html).toContain('aria-label="5-hour usage"');
    expect(html).not.toContain("Weekly");
    // Read live: no report time to show.
    expect(html).not.toContain("Updated");
  });

  test("renders the 5-hour and weekly windows of a Claude report with when it was reported", () => {
    const nowMs = Date.parse("2026-10-22T10:12:00.000Z");
    const weeklyReset = Math.floor(Date.parse("2026-10-26T09:00:00.000Z") / 1_000);
    const html = renderToStaticMarkup(
      <ProviderRemainingUsageLine
        nowMs={nowMs}
        remaining={{
          accountId: "account-1",
          provider: "claude",
          availability: "available",
          primary: { usedPercent: 23, windowDurationMins: 300, resetsAt: nowMs / 1_000 + 11_520 },
          secondary: { usedPercent: 41, windowDurationMins: 10_080, resetsAt: weeklyReset },
          observedAt: "2026-10-22T10:00:00.000Z",
        }}
      />,
    );
    const resetDate = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric" }).format(
      new Date(weeklyReset * 1_000),
    );
    expect(html).toContain("5-hour · 23% used · resets in 3h 12m");
    expect(html).toContain(`Weekly · 41% used · resets ${resetDate}`);
    // A date, not a bare weekday: a reset almost a week away must not read as today.
    expect(resetDate).toMatch(/\d/);
    expect(html).toContain("Updated 12 min ago");
    expect(html.indexOf("5-hour")).toBeLessThan(html.indexOf("Weekly"));
  });

  test("says a Claude window has reset instead of showing its stale percent", () => {
    const nowMs = Date.parse("2026-10-22T16:00:00.000Z");
    const html = renderToStaticMarkup(
      <ProviderRemainingUsageLine
        nowMs={nowMs}
        remaining={{
          accountId: "account-1",
          provider: "claude",
          availability: "available",
          primary: { usedPercent: 87, windowDurationMins: 300, resetsAt: nowMs / 1_000 - 60 },
          secondary: null,
          observedAt: "2026-10-22T10:00:00.000Z",
        }}
      />,
    );
    expect(html).toContain("5-hour · reset since this update");
    expect(html).not.toContain("87%");
    expect(html).toContain("Updated 6h ago");
  });

  test("labels windows by their length", () => {
    expect(usageWindowLabel(300)).toBe("5-hour");
    expect(usageWindowLabel(10_080)).toBe("Weekly");
    expect(usageWindowLabel(1_440)).toBe("1-day");
    expect(usageWindowLabel(90)).toBe("90-minute");
  });

  test("says a Claude account has no reported usage yet, and never fabricates malformed quota", () => {
    expect(
      renderToStaticMarkup(
        <ProviderRemainingUsageLine
          remaining={{
            accountId: "account-1",
            provider: "claude",
            availability: "not_observed",
            primary: null,
            secondary: null,
            observedAt: null,
          }}
        />,
      ),
    ).toContain("No usage reported yet. It updates when this account runs a turn.");
    expect(renderToStaticMarkup(<ProviderRemainingUsageLine remaining={null} unavailable />)).toContain(
      "Usage left not available",
    );
  });
});
