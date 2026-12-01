import { describe, expect, test } from "bun:test";
import { resolveAgentSpendStopPolicy } from "./agent-spend-stop-policy.ts";
import { AGENT_TURN_ABORT_REASONS } from "./agent-turn-abort-disposition.ts";

const refill = new Date("2026-10-30T00:00:00Z");
const end = new Date("2026-11-04T00:00:00Z");

describe("resolveAgentSpendStopPolicy", () => {
  test("turns a trial ceiling abort into a completed trial stop", () => {
    expect(
      resolveAgentSpendStopPolicy({
        trialCeilingRefillsAt: refill,
        trialCeilingEndsAt: end,
        stoppedBudget: true,
        abortReason: AGENT_TURN_ABORT_REASONS.TrialDailyUsed,
        budgetPaused: false,
        interruptedBeforeTrial: false,
      }),
    ).toMatchObject({ trialStopRefillsAt: refill, trialStopEndsAt: end, budgetStopped: false, interrupted: false });
  });

  test("keeps paid-budget and user stops distinct", () => {
    expect(
      resolveAgentSpendStopPolicy({
        trialCeilingRefillsAt: null,
        trialCeilingEndsAt: null,
        stoppedBudget: true,
        abortReason: AGENT_TURN_ABORT_REASONS.BudgetPause,
        budgetPaused: true,
        interruptedBeforeTrial: false,
      }),
    ).toEqual({ trialStopRefillsAt: null, trialStopEndsAt: null, budgetStopped: true, interrupted: false });
    expect(
      resolveAgentSpendStopPolicy({
        trialCeilingRefillsAt: null,
        trialCeilingEndsAt: null,
        stoppedBudget: false,
        abortReason: AGENT_TURN_ABORT_REASONS.UserStop,
        budgetPaused: false,
        interruptedBeforeTrial: true,
      }).interrupted,
    ).toBe(true);
  });
});
