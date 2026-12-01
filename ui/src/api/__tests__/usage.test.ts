import { describe, expect, it } from "bun:test";
import * as v from "valibot";
import { buildTeamUsagePath, TEAM_USAGE_KINDS, TeamUsageResponseSchema } from "../usage";

describe("buildTeamUsagePath", () => {
  it("targets the team-scoped usage endpoint", () => {
    expect(buildTeamUsagePath()).toBe("/teams/usage");
  });

  it("serializes an optional date window", () => {
    expect(buildTeamUsagePath({ from: "2026-06-01", to: "2026-06-30" })).toBe(
      "/teams/usage?from=2026-06-01&to=2026-06-30",
    );
  });
});

describe("TeamUsageResponseSchema", () => {
  it("accepts the camelCase response after API boundary conversion", () => {
    const parsed = v.safeParse(TeamUsageResponseSchema, {
      team: { id: "team-1", name: "Design Team" },
      period: { from: "2026-06-01", to: "2026-06-30", resetAt: "2026-07-01T00:00:00.000Z" },
      budget: {
        limitUsd: 200,
        creditBalanceUsd: 50,
        effectiveLimitUsd: 250,
        usedUsd: 42,
        remainingUsd: 208,
        usagePct: 16.8,
        unlimitedBudget: false,
        userCapUsd: 75,
        blockReason: null,
      },
      me: person(),
      totals: {
        studioTokens: tokenCounts(100, 20),
        subscriptionTokens: tokenCounts(900, 80),
        totalRecords: 2,
        runCount: 1,
        totalSpendUsd: 42,
        tokenSpendUsd: 40,
        imageGenSpendUsd: 2,
        videoGenSpendUsd: 0,
        connectorUsageSpendUsd: 0,
        otherSpendUsd: 1,
        imageGenCount: 1,
        videoGenCount: 0,
      },
      byModel: [
        {
          model: "claude-opus-4-8",
          type: "token",
          spendUsd: 40,
          spendPct: 95.2,
          totalRecords: 1,
        },
        {
          model: "vercel-sandbox",
          type: "sandbox_compute",
          spendUsd: 1,
          spendPct: 2.4,
          totalRecords: 1,
        },
        {
          model: "composio:call:gmail:GMAIL_FETCH_EMAILS",
          type: "connector_usage",
          spendUsd: 0.002,
          spendPct: 0.1,
          totalRecords: 2,
        },
        {
          model: "whisper-1",
          type: "audio_transcription",
          spendUsd: 0.01,
          spendPct: 0.1,
          totalRecords: 1,
        },
        {
          model: "vercel-drive-storage",
          type: "drive_storage",
          spendUsd: 0.1,
          spendPct: 0.2,
          totalRecords: 1,
        },
      ],
      daily: [
        {
          date: "2026-06-15",
          totalSpendUsd: 42,
          tokenSpendUsd: 40,
          imageGenSpendUsd: 2,
          videoGenSpendUsd: 0,
          connectorUsageSpendUsd: 0,
          otherSpendUsd: 1,
          totalRecords: 2,
          models: [{ model: "claude-opus-4-8", spendUsd: 40 }],
        },
      ],
      taskSourcesDaily: [{ date: "2026-06-15", agentTasks: 4, humanTasks: 1 }],
      users: [person()],
    });

    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.output.totals?.studioTokens.inputTokens).toBe(100);
      expect(parsed.output.totals?.subscriptionTokens.inputTokens).toBe(900);
      expect(parsed.output.totals?.totalSpendUsd).toBe(42);
    }
  });

  it("labels connected-app usage as its own Apps kind", () => {
    expect(TEAM_USAGE_KINDS).toContain("connector_usage");
  });

  it("rejects a response that omits the Apps spend bucket", () => {
    const { connectorUsageSpendUsd: _omitted, ...withoutApps } = person();
    const parsed = v.safeParse(TeamUsageResponseSchema, {
      team: null,
      period: { from: null, to: null, resetAt: null },
      budget: null,
      me: withoutApps,
      totals: null,
      byModel: [],
      daily: [],
      taskSourcesDaily: [],
      users: null,
    });

    expect(parsed.success).toBe(false);
  });

  it("reads zero tokens from a worker that predates the per-source token counters", () => {
    const { studioTokens: _studio, subscriptionTokens: _subscription, ...legacyPerson } = person();
    const parsed = v.safeParse(TeamUsageResponseSchema, {
      team: null,
      period: { from: null, to: null, resetAt: null },
      budget: null,
      me: legacyPerson,
      totals: {
        totalRecords: 2,
        runCount: 1,
        totalSpendUsd: 42,
        tokenSpendUsd: 40,
        imageGenSpendUsd: 2,
        videoGenSpendUsd: 0,
        connectorUsageSpendUsd: 0,
        otherSpendUsd: 0,
        imageGenCount: 1,
        videoGenCount: 0,
      },
      byModel: [],
      daily: [],
      taskSourcesDaily: [],
      users: [legacyPerson],
    });

    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const zero = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
    expect(parsed.output.totals).toMatchObject({ studioTokens: zero, subscriptionTokens: zero, totalSpendUsd: 42 });
    expect(parsed.output.me).toMatchObject({ studioTokens: zero, subscriptionTokens: zero, spendUsd: 42 });
    expect(parsed.output.users?.[0]).toMatchObject({ studioTokens: zero, subscriptionTokens: zero });
    // Each row gets its own zero object, so one view never mutates another's counters.
    expect(parsed.output.totals?.studioTokens).not.toBe(parsed.output.me?.studioTokens);
  });

  it("rejects unknown usage model types", () => {
    const parsed = v.safeParse(TeamUsageResponseSchema, {
      team: null,
      period: { from: null, to: null, resetAt: null },
      budget: null,
      me: null,
      totals: null,
      byModel: [
        {
          model: "mystery",
          type: "audio_gen",
          spendUsd: 1,
          spendPct: 100,
          totalRecords: 1,
        },
      ],
      daily: [],
      taskSourcesDaily: [],
      users: null,
    });

    expect(parsed.success).toBe(false);
  });
});

function person() {
  return {
    studioTokens: tokenCounts(100, 20),
    subscriptionTokens: tokenCounts(900, 80),
    userId: "user-1",
    email: "member@example.test",
    name: "Member",
    spendUsd: 42,
    spendPct: 100,
    runCount: 1,
    totalRecords: 2,
    tokenSpendUsd: 40,
    imageGenSpendUsd: 2,
    videoGenSpendUsd: 0,
    connectorUsageSpendUsd: 0,
    otherSpendUsd: 1,
    topModel: "claude-opus-4-8",
    lastActivityAt: "2026-06-15T00:00:00.000Z",
  };
}

function tokenCounts(inputTokens: number, outputTokens: number) {
  return { inputTokens, outputTokens, cacheReadInputTokens: 500, cacheCreationInputTokens: 30 };
}
