/**
 * The single wire shape of `GET /billing/status`.
 *
 * This endpoint has two producers — `getCurrentSubscription` when billing is
 * configured, and the free-verdict handler in `route-entries.ts` when it is not — and
 * one consumer, `ui/src/api/billing.ts`. They drifted twice: the disabled
 * producer never learned about the `entitled` verdict, and the configured
 * producer serialized its internal camelCase object straight onto a wire that
 * AGENTS.md defines as snake_case.
 *
 * Both failures are the same failure: a field that exists in the internal shape
 * but not at the boundary. So the boundary is one function here, and both
 * producers go through it. A producer cannot hand-roll this payload any more,
 * and a new field on `SubscriptionInfo` has exactly one place to be serialized.
 */

import { TRIAL_MODEL_POLICY } from "@/agent/model-capabilities/trial-model-policy.ts";
import { NO_AGENT_TRIAL_STATUS } from "./agent-trial.ts";
import type { QuotaBlockReason, SubscriptionInfo } from "./billing-service.ts";

/** The free trial on the wire. Percentages and times only reach the UI copy; never dollars. */
interface BillingTrialWire {
  state: "eligible" | "active" | "ended" | "none";
  /** 1-based day of the trial while it is active; null otherwise. */
  day: number | null;
  days_total: number;
  /** 0–100 of today's allowance used while active; 100 means used up. */
  used_pct_today: number | null;
  /** ISO: when today's allowance is fresh again, while active. */
  refills_at: string | null;
  /** ISO: when the trial ends (active) or ended (ended). */
  ends_at: string | null;
  allowance_cents: number | null;
  /**
   * What an active trial, or the one the next message starts, may run
   * (`TRIAL_MODEL_POLICY`); null otherwise. The picker locks every other model
   * and tier with it; the server enforces it.
   */
  model_policy: { models: string[]; max_effort: string; default_effort: string } | null;
  /** While active: the task whose first message started the trial. */
  started_by_task_id: string | null;
  /** Once ended: the tasks the person created during the trial. */
  tasks_created: number | null;
}

interface BillingStatusWire {
  plan: string;
  plan_name: string;
  status: string;
  usage: number;
  limit: number;
  period_start: string | null;
  period_end: string | null;
  cancel_at_period_end: boolean;
  credit_balance: number;
  entitled: boolean;
  block_reason: QuotaBlockReason | null;
  has_team_budget: boolean;
  trial: BillingTrialWire;
  manual_trial_seat: boolean;
}

/**
 * What the account looks like when billing is disabled for the environment.
 *
 * `plan: "none"` says this environment sells nothing; it never means the user is
 * refused. Nothing gates a turn here, so the admission verdict is a free yes —
 * omitting it makes the composer read `undefined` as a refusal and paywalls
 * every non-bypass user of the environment.
 *
 * Typed as `SubscriptionInfo` on purpose: a new field on the contract fails to
 * compile here until this producer answers it too.
 */
export const FREE_BILLING_STATUS: SubscriptionInfo = {
  plan: "none",
  planName: "Free",
  status: "inactive",
  usage: 0,
  limit: 0,
  periodStart: null,
  periodEnd: null,
  cancelAtPeriodEnd: false,
  creditBalance: 0,
  entitled: true,
  blockReason: null,
  hasTeamBudget: false,
  // Nothing is sold here, so there is no trial to offer either.
  trial: NO_AGENT_TRIAL_STATUS,
  manualTrialSeat: false,
};

/** Serialize the internal subscription shape onto the snake_case wire. */
export function toBillingStatusWire(info: SubscriptionInfo): BillingStatusWire {
  return {
    plan: info.plan,
    plan_name: info.planName,
    status: info.status,
    usage: info.usage,
    limit: info.limit,
    period_start: info.periodStart,
    period_end: info.periodEnd,
    cancel_at_period_end: info.cancelAtPeriodEnd,
    credit_balance: info.creditBalance,
    entitled: info.entitled,
    block_reason: info.blockReason,
    has_team_budget: info.hasTeamBudget,
    trial: {
      state: info.trial.state,
      day: info.trial.day,
      days_total: info.trial.daysTotal,
      used_pct_today: info.trial.usedPctToday,
      refills_at: info.trial.refillsAt,
      ends_at: info.trial.endsAt,
      allowance_cents: info.trial.allowanceCents,
      model_policy:
        // Eligible too: the first message starts the trial, so the composer must
        // already send no more than Medium on a trial model, or that message is refused.
        info.trial.state === "active" || info.trial.state === "eligible"
          ? {
              models: [...TRIAL_MODEL_POLICY.models],
              max_effort: TRIAL_MODEL_POLICY.maxEffort,
              default_effort: TRIAL_MODEL_POLICY.defaultEffort,
            }
          : null,
      started_by_task_id: info.trial.startedByTaskId,
      tasks_created: info.trial.tasksCreated,
    },
    manual_trial_seat: info.manualTrialSeat,
  };
}
