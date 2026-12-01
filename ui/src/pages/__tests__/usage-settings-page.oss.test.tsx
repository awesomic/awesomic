// Public-only test (open-source edition): no plans, budgets, top-ups or human designers, so the Usage
// page has no budget card and no "AI vs human tasks" chart, and its copy names this Studio's keys.
import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import type { TeamUsageResponse } from "@/api/usage";
import { UsageBudgetPanel } from "@/components/billing/UsageBudgetPanel";
import { UsageTaskSourceCard } from "@/components/settings/UsageTaskSourceCard";
import { HOSTING_COPY } from "@/lib/credits-name";

describe("Usage settings on a self-hosted Studio", () => {
  test("shows no budget card, even when the worker reports a budget", () => {
    const usage = {
      period: { resetAt: "2026-12-01T00:00:00Z" },
      budget: {
        usedUsd: 0,
        limitUsd: 0,
        effectiveLimitUsd: 0,
        creditBalanceUsd: 0,
        remainingUsd: 0,
        usagePct: 0,
        unlimitedBudget: false,
        userCapUsd: null,
      },
    } as unknown as TeamUsageResponse;
    expect(renderToString(<UsageBudgetPanel usage={usage} />)).toBe("");
  });

  test("shows no AI vs human tasks chart, even with tasks in the period", () => {
    const days = [{ date: "2026-11-18", agentTasks: 3, humanTasks: 1 }];
    expect(renderToString(<UsageTaskSourceCard days={days} from="2026-11-01" to="2026-11-30" />)).toBe("");
  });

  test("the cost intro and Connect agents copy mention no budget or credits", () => {
    for (const copy of [HOSTING_COPY.usageCostIntro, HOSTING_COPY.connectAgentsIntro]) {
      expect(copy).not.toMatch(/budget|credit|top-up|plan/i);
    }
    expect(HOSTING_COPY.connectAgentsIntro).toContain("this Studio's model keys");
  });
});
