import { type BillingStatus, NO_BILLING_TRIAL } from "../api/billing";

/** Plans we surface a low-balance prompt for, with the dollar floor that flips "low". */
export const LOW_BALANCE_THRESHOLD = {
  starter: 10,
  pro: 20,
  studio: 50,
} as const;

/** Plan-tuned default highlight in the top-up modal, in cents. */
export const RECOMMENDED_TOPUP_CENTS = {
  starter: 5000,
  pro: 10000,
  studio: 20000,
} as const;

/** Top-up floor, in dollars. Mirrors the worker's credits minimum for `/billing/purchase` (500 cents). */
export const MIN_TOPUP_DOLLARS = 5;

/** Top-up ceiling, in dollars. Mirrors the worker's credits maximum for `/billing/purchase` (20000 cents). */
export const MAX_TOPUP_DOLLARS = 200;

/** Amounts the − / + stepper snaps to, in dollars, ascending from the floor to the ceiling. */
export const TOPUP_STEPS_DOLLARS: readonly number[] = [5, 10, 15, 20, 25, 30, 40, 50, 75, 100, 150, 200];

/** Index of the largest step not above `dollars` (0 below the first step). */
function topupStepIndex(dollars: number): number {
  let index = 0;
  TOPUP_STEPS_DOLLARS.forEach((step, i) => {
    if (dollars >= step) index = i;
  });
  return index;
}

/**
 * The neighbouring snap step for the − / + buttons; stays put at either end.
 * A typed amount between two steps moves down to the step below it, or up to the next one;
 * one below the floor moves up to the floor.
 */
export function stepTopupDollars(dollars: number, direction: -1 | 1): number {
  const index = topupStepIndex(dollars);
  const current = TOPUP_STEPS_DOLLARS[index] ?? MIN_TOPUP_DOLLARS;
  if (direction === -1 && dollars > current) return current;
  if (direction === 1 && dollars < current) return current;
  const next = Math.min(TOPUP_STEPS_DOLLARS.length - 1, Math.max(0, index + direction));
  return TOPUP_STEPS_DOLLARS[next] ?? current;
}

export type BannerPlan = keyof typeof LOW_BALANCE_THRESHOLD;
export type BalanceState = "none" | "ok" | "low" | "out";

export interface BalanceInfo {
  state: BalanceState;
  /** Dollars; may be negative. Callers clamp for display. */
  remaining: number;
  /** Checkout plan ID when a threshold applies, else null. */
  plan: BannerPlan | null;
}

function isBannerPlan(plan: string): plan is BannerPlan {
  return plan === "starter" || plan === "pro" || plan === "studio";
}

const SIM_PLAN_LIMITS: Record<BannerPlan, number> = {
  starter: 99,
  pro: 199,
  studio: 499,
};

const SIM_PLAN_DEFAULT_USAGE: Record<BannerPlan, number> = {
  starter: 25,
  pro: 75,
  studio: 175,
};

export function deriveBalance(status: BillingStatus | null): BalanceInfo {
  if (!status || status.limit <= 0 || !isBannerPlan(status.plan)) {
    return { state: "none", remaining: 0, plan: null };
  }

  const plan = status.plan;
  const remaining = status.limit + status.creditBalance - status.usage;

  if (remaining <= 0) {
    return { state: "out", remaining, plan };
  }

  if (remaining <= LOW_BALANCE_THRESHOLD[plan]) {
    return { state: "low", remaining, plan };
  }

  return { state: "ok", remaining, plan };
}

export function resolveSimBillingStatus(
  realStatus: BillingStatus | null,
  searchParams: URLSearchParams,
  enabled: boolean,
): BillingStatus | null {
  if (!enabled) return realStatus;

  const simPlan = searchParams.get("simPlan");
  if (!simPlan) return realStatus;
  if (!isBannerPlan(simPlan)) return realStatus;

  const limit = SIM_PLAN_LIMITS[simPlan];
  const creditBalance = 0;
  const simState = searchParams.get("simState");
  let usage = SIM_PLAN_DEFAULT_USAGE[simPlan];

  if (simState === "out") {
    usage = limit + creditBalance;
  } else if (simState === "low") {
    usage = limit + creditBalance - LOW_BALANCE_THRESHOLD[simPlan];
  }

  return {
    plan: simPlan,
    planName: simPlan.charAt(0).toUpperCase() + simPlan.slice(1),
    status: "active",
    usage,
    limit,
    creditBalance,
    periodStart: null,
    periodEnd: null,
    cancelAtPeriodEnd: false,
    // Every simulated plan here is a personal subscription, which the server
    // reports as entitled — this simulator drives the balance banner, not the
    // composer's gate verdict.
    entitled: true,
    blockReason: null,
    hasTeamBudget: false,
    trial: NO_BILLING_TRIAL,
    manualTrialSeat: false,
  };
}
