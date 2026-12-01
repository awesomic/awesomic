import { describe, expect, test } from "bun:test";
import type { BillingStatus } from "../../api/billing";
import {
  deriveBalance,
  LOW_BALANCE_THRESHOLD,
  MAX_TOPUP_DOLLARS,
  MIN_TOPUP_DOLLARS,
  RECOMMENDED_TOPUP_CENTS,
  resolveSimBillingStatus,
  stepTopupDollars,
  TOPUP_STEPS_DOLLARS,
} from "../billing-balance";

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
    ...overrides,
  };
}

describe("deriveBalance", () => {
  test("null status -> none", () => {
    expect(deriveBalance(null)).toEqual({ state: "none", remaining: 0, plan: null });
  });

  test("free/none plan -> none", () => {
    expect(deriveBalance(status({ plan: "none", limit: 0 })).state).toBe("none");
    expect(deriveBalance(status({ plan: "free", limit: 0 })).state).toBe("none");
  });

  test("unknown paid plan -> none (forward-safe)", () => {
    expect(deriveBalance(status({ plan: "enterprise", limit: 999 })).state).toBe("none");
  });

  test("starter: healthy remaining -> ok", () => {
    expect(deriveBalance(status({ usage: 50 })).state).toBe("ok");
  });

  test("starter: remaining exactly at $10 threshold -> low", () => {
    expect(deriveBalance(status({ usage: 89 })).state).toBe("low");
  });

  test("starter: just above $10 threshold -> ok", () => {
    expect(deriveBalance(status({ usage: 88.5 })).state).toBe("ok");
  });

  test("starter: remaining 0 -> out", () => {
    expect(deriveBalance(status({ usage: 99 })).state).toBe("out");
  });

  test("starter: negative remaining -> out, remaining preserved negative", () => {
    const result = deriveBalance(status({ usage: 104 }));
    expect(result.state).toBe("out");
    expect(result.remaining).toBe(-5);
  });

  test("pro: $20 threshold -> low at exactly 20 remaining", () => {
    expect(deriveBalance(status({ plan: "pro", planName: "Pro", limit: 199, usage: 179 })).state).toBe("low");
  });

  test("pro: 21 remaining -> ok", () => {
    expect(deriveBalance(status({ plan: "pro", planName: "Pro", limit: 199, usage: 178 })).state).toBe("ok");
  });

  test("studio: $50 threshold -> low at exactly 50 remaining", () => {
    expect(deriveBalance(status({ plan: "studio", planName: "Studio", limit: 499, usage: 449 })).state).toBe("low");
  });

  test("creditBalance counts toward remaining", () => {
    expect(deriveBalance(status({ usage: 60, creditBalance: 50 })).state).toBe("ok");
  });

  test("plan field echoed for checkout plans only", () => {
    expect(deriveBalance(status({})).plan).toBe("starter");
    expect(deriveBalance(status({ plan: "pro", limit: 199 })).plan).toBe("pro");
    expect(deriveBalance(status({ plan: "studio", limit: 499 })).plan).toBe("studio");
  });
});

describe("resolveSimBillingStatus", () => {
  test("returns real status when dev sim is disabled", () => {
    const real = status({ usage: 5 });

    expect(resolveSimBillingStatus(real, new URLSearchParams("simPlan=starter&simState=out"), false)).toBe(real);
  });

  test("returns real status when simPlan is absent", () => {
    const real = status({ usage: 5 });

    expect(resolveSimBillingStatus(real, new URLSearchParams("simState=out"), true)).toBe(real);
  });

  test("starter low sim lands exactly on the starter threshold", () => {
    const simulated = resolveSimBillingStatus(null, new URLSearchParams("simPlan=starter&simState=low"), true);

    expect(simulated?.plan).toBe("starter");
    expect(simulated?.limit).toBe(99);
    expect(deriveBalance(simulated).state).toBe("low");
    expect(deriveBalance(simulated).remaining).toBe(10);
  });

  test("pro out sim lands at zero remaining", () => {
    const simulated = resolveSimBillingStatus(null, new URLSearchParams("simPlan=pro&simState=out"), true);

    expect(simulated?.plan).toBe("pro");
    expect(simulated?.limit).toBe(199);
    expect(deriveBalance(simulated).state).toBe("out");
    expect(deriveBalance(simulated).remaining).toBe(0);
  });

  test("unknown sim plan returns the real status", () => {
    const real = status({ usage: 5 });

    expect(resolveSimBillingStatus(real, new URLSearchParams("simPlan=enterprise&simState=out"), true)).toBe(real);
  });
});

describe("constants", () => {
  test("thresholds", () => {
    expect(LOW_BALANCE_THRESHOLD).toEqual({ starter: 10, pro: 20, studio: 50 });
  });

  test("recommended cents", () => {
    expect(RECOMMENDED_TOPUP_CENTS).toEqual({ starter: 5000, pro: 10000, studio: 20000 });
  });

  test("stepper steps run ascending from the top-up floor to the ceiling the server accepts", () => {
    expect(MIN_TOPUP_DOLLARS).toBe(5);
    expect(MAX_TOPUP_DOLLARS).toBe(200);
    expect(TOPUP_STEPS_DOLLARS[0]).toBe(MIN_TOPUP_DOLLARS);
    expect(TOPUP_STEPS_DOLLARS.at(-1)).toBe(MAX_TOPUP_DOLLARS);
    expect([...TOPUP_STEPS_DOLLARS].sort((a, b) => a - b)).toEqual([...TOPUP_STEPS_DOLLARS]);
  });

  test("every plan's recommended top-up is a step the stepper can land on", () => {
    for (const cents of Object.values(RECOMMENDED_TOPUP_CENTS)) {
      expect(TOPUP_STEPS_DOLLARS).toContain(cents / 100);
    }
  });
});

describe("stepTopupDollars", () => {
  test("− / + move to the neighbouring step", () => {
    expect(stepTopupDollars(50, 1)).toBe(75);
    expect(stepTopupDollars(50, -1)).toBe(40);
  });

  test("a typed amount between steps snaps to the step below or the next one up", () => {
    expect(stepTopupDollars(60, -1)).toBe(50);
    expect(stepTopupDollars(60, 1)).toBe(75);
    expect(stepTopupDollars(42.35, -1)).toBe(40);
  });

  test("stays put at either end", () => {
    expect(stepTopupDollars(MIN_TOPUP_DOLLARS, -1)).toBe(MIN_TOPUP_DOLLARS);
    expect(stepTopupDollars(MAX_TOPUP_DOLLARS, 1)).toBe(MAX_TOPUP_DOLLARS);
  });

  test("an amount outside the range steps back inside it", () => {
    expect(stepTopupDollars(2, 1)).toBe(MIN_TOPUP_DOLLARS);
    expect(stepTopupDollars(5000, -1)).toBe(MAX_TOPUP_DOLLARS);
  });
});
