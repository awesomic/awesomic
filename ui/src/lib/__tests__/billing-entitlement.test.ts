import { describe, expect, test } from "bun:test";
import type { BillingStatus } from "../../api/billing";
import { isBillingEntitled, isQuotaBypassUser } from "../billing-entitlement";
import { instanceUiDefaults } from "../instance-ui-defaults";

function status(overrides: Partial<BillingStatus>): BillingStatus {
  return {
    plan: "starter",
    planName: "Basic",
    status: "active",
    usage: 0,
    limit: 99,
    creditBalance: 0,
    periodStart: null,
    periodEnd: null,
    cancelAtPeriodEnd: false,
    entitled: true,
    blockReason: null,
    hasTeamBudget: false,
    ...overrides,
  };
}

const noPlan = status({
  plan: "none",
  planName: "No Plan",
  status: "none",
  limit: 0,
  entitled: false,
  blockReason: null,
});

const unlimitedTeam = status({ plan: "team", planName: "Team", status: "team", limit: 0 });

const exhaustedTeam = status({
  plan: "team",
  planName: "Team",
  status: "team",
  limit: 99,
  entitled: false,
  blockReason: "team_budget_exhausted",
});

const cappedUser = status({
  plan: "team",
  planName: "Team",
  status: "team",
  limit: 99,
  entitled: false,
  blockReason: "user_monthly_cap_exhausted",
});

describe("isBillingEntitled", () => {
  test("unknown status is entitled so the UI never pre-empts the server", () => {
    expect(isBillingEntitled(null)).toBe(true);
    expect(isBillingEntitled(undefined)).toBe(true);
  });

  test("the gate's refusal is the only value that blocks", () => {
    expect(isBillingEntitled(noPlan)).toBe(false);
  });

  test("a personal subscription plan is entitled", () => {
    expect(isBillingEntitled(status({ plan: "pro", planName: "Pro" }))).toBe(true);
  });

  test("a team entitlement with no personal plan and no limit is entitled", () => {
    // What the server reports for a team with unlimited_budget and no
    // subscriptions row: the gate admits the turn, so the composer must open.
    expect(isBillingEntitled(unlimitedTeam)).toBe(true);
  });

  test("a funded team that is out of budget is not entitled", () => {
    // The regression #1906 shipped: `plan` stays "team" because a team funds
    // this account, but the gate refuses the turn. Keying the composer on the
    // funding descriptor opened it for a turn the server answers with 402.
    expect(exhaustedTeam.plan).not.toBe("none");
    expect(isBillingEntitled(exhaustedTeam)).toBe(false);
  });

  test("a user over their team's monthly cap is not entitled", () => {
    expect(cappedUser.plan).not.toBe("none");
    expect(isBillingEntitled(cappedUser)).toBe(false);
  });

  // This is the first test in the file to pass a verdict-less payload, so the
  // helper's report-once latch is still unset here. Keep it that way: later
  // tests assert return values only.
  test("an absent verdict is entitled and reported once, and a false verdict is neither", () => {
    // A producer that predates `entitled` — the billing-disabled
    // `/billing/status` was the real one. Absent is not the same as false:
    // reading `undefined` as a refusal paywalls every non-bypass user of that
    // environment, which is the failure this change exists to remove. Fail open;
    // the server is still the authority and still answers 402 to refuse.
    const { entitled: _dropped, ...legacy } = status({});
    const errors: unknown[][] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };

    let blockedVerdict: boolean;
    let firstLegacy: boolean;
    let secondLegacy: boolean;
    try {
      // A verdict that is present and false is a real refusal, not a gap.
      blockedVerdict = isBillingEntitled(exhaustedTeam);
      expect(errors.length).toBe(0);

      firstLegacy = isBillingEntitled(legacy as BillingStatus);
      secondLegacy = isBillingEntitled(legacy as BillingStatus);
    } finally {
      console.error = original;
    }

    expect(blockedVerdict).toBe(false);
    expect(firstLegacy).toBe(true);
    expect(secondLegacy).toBe(true);
    // Loud once, not once per render — this runs inside a component body.
    expect(errors.length).toBe(1);
    expect(String(errors[0]?.[0])).toMatch(/entitled/i);
  });

  test("a payload with a non-boolean verdict is treated as absent, not as blocked", () => {
    expect(isBillingEntitled({ ...status({}), entitled: "true" } as unknown as BillingStatus)).toBe(true);
  });
});

describe("isQuotaBypassUser", () => {
  test("app admins and the instance's staff email domains bypass; everyone else does not", () => {
    expect(isQuotaBypassUser({ role: "admin", email: "someone@example.com" })).toBe(true);
    for (const domain of instanceUiDefaults.staffEmailDomains) {
      expect(isQuotaBypassUser({ role: "user", email: `ana@${domain}` })).toBe(true);
      expect(isQuotaBypassUser({ role: "user", email: `ana@${domain}.example.com` })).toBe(false);
    }
    expect(isQuotaBypassUser({ role: "user", email: "ana@example.com" })).toBe(false);
    expect(isQuotaBypassUser(null)).toBe(false);
  });
});
