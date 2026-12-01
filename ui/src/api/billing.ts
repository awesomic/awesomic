import type { AgentReasoningEffort } from "../lib/agent-models";
import { ApiError, request } from "./client";
import type { TeamPlanTier } from "./team-plans";

/**
 * Mirrors `QuotaBlockReason` in worker-engine/src/billing/billing-service.ts.
 * One list, so the usage feed's validator cannot fall behind the status feed's type.
 */
export const BILLING_BLOCK_REASONS = [
  // The pooled model: the team wallet, the per-user cap, an admin's budget.
  "team_budget_exhausted",
  "user_monthly_cap_exhausted",
  "personal_budget_exhausted",
  // A team that buys one subscription and gives each member their own plan:
  // the gate asks about this person rather than about the team.
  "no_plan",
  "plan_budget_used",
  // A free trial's allowance for the current 24h window is used up; `trial.refillsAt` says when it is fresh.
  "trial_daily_used",
] as const;
export type BillingBlockReason = (typeof BILLING_BLOCK_REASONS)[number];

/**
 * `/billing/status` has more than one producer, and every one of them must
 * answer every field below — a field a producer omits arrives here as
 * `undefined`, which is not the same as the value it should have had.
 *
 * The wire is snake_case and `api/client.ts` converts it once; these are the
 * camelCase names the UI sees.
 *
 * Producers, as of this contract:
 * 1. Both server paths — billing configured and billing disabled — through the
 *    single serializer in `worker-engine/src/billing/billing-status-wire.ts`.
 * 2. `billing-balance.ts` `resolveSimBillingStatus` — client-side QA simulator.
 * 3. `ui/e2e/*.spec.ts` route mocks.
 *
 * Adding a field here means updating all of them. `isBillingEntitled` reports a
 * missing verdict at runtime rather than trusting that this stayed true.
 */
/**
 * The person's 7-day free trial, mirroring `AgentTrialStatus` in
 * worker-engine/src/billing/agent-trial.ts. Percentages and times only: the UI
 * never shows the allowance in dollars.
 */
export interface BillingTrial {
  /** `eligible`: no trial yet and the next Agent message would start one. `none`: a plan or staff rules it out. */
  state: "eligible" | "active" | "ended" | "none";
  /** 1-based day while active, else null. */
  day: number | null;
  daysTotal: number;
  /** 0–100 of today's allowance used while active; 100 means used up. */
  usedPctToday: number | null;
  /** ISO: when today's allowance is fresh again, while active. */
  refillsAt: string | null;
  /** ISO: when the trial ends (active) or ended (ended). */
  endsAt: string | null;
  allowanceCents: number | null;
  /**
   * What an active trial, or the one the next message starts, may run. Mirrors
   * `TRIAL_MODEL_POLICY` in worker-engine/src/agent/model-capabilities/trial-model-policy.ts;
   * null otherwise. The picker locks every other model and tier; the server refuses them.
   */
  modelPolicy: TrialModelPolicy | null;
  /** While active: the task whose first message started the trial, where the chat says it started. */
  startedByTaskId: string | null;
  /** Once ended: the tasks the person created during the trial. */
  tasksCreated: number | null;
}

/** The models and reasoning tiers a free trial may run. */
export interface TrialModelPolicy {
  models: string[];
  maxEffort: AgentReasoningEffort;
  defaultEffort: AgentReasoningEffort;
}

export const NO_BILLING_TRIAL: BillingTrial = {
  state: "none",
  day: null,
  daysTotal: 7,
  usedPctToday: null,
  refillsAt: null,
  endsAt: null,
  allowanceCents: null,
  modelPolicy: null,
  startedByTaskId: null,
  tasksCreated: null,
};

export interface BillingStatus {
  /**
   * What funds this account: a plan id, `"team"`, or `"none"`. Display metadata
   * only — a funded team reports `"team"` even when its budget is exhausted.
   * Use `entitled` to decide whether a generation may start.
   */
  plan: string;
  planName: string;
  status: string;
  usage: number;
  limit: number;
  creditBalance: number;
  periodStart: string | null;
  periodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  /** The server turn gate's admission verdict. */
  entitled: boolean;
  /** Set only when `entitled` is false and the gate named an exhaustion reason. */
  blockReason: BillingBlockReason | null;
  /**
   * Whether the server measured this team against a team budget a platform admin set,
   * which nobody on the team can top up. Decides how `team_budget_exhausted` reads.
   */
  hasTeamBudget: boolean;
  trial: BillingTrial;
  /** The person's seat is a manual trial seat (Admin → Billing ops → Trial seats): a held task offers Start free trial. */
  manualTrialSeat: boolean;
}

export async function getBillingStatus(): Promise<BillingStatus> {
  return request<BillingStatus>("/billing/status");
}

/**
 * Re-read the signed-in user's billing from the billing owner, then answer the
 * same shape as `/billing/status`. Polled on return from Checkout until the
 * new plan or top-up shows.
 */
export async function refreshBillingStatus(): Promise<BillingStatus> {
  // No retries: the page's confirmation backoff owns re-reading, and falls
  // back to the local status for any one sync that fails.
  return request<BillingStatus>("/billing/refresh", { method: "POST", retry: false });
}

// The portal never retries: each attempt opens a new Stripe session, and the server's
// failures already carry the sentence to show — retrying only delays it.

export async function createPortal(): Promise<{ url: string }> {
  return request<{ url: string }>("/billing/portal", {
    method: "POST",
    body: { returnUrl: `${window.location.origin}/settings/billing` },
    retry: false,
  });
}

export type BillingSubscriptionKind = "agents" | "talent";
export type BillingSubscriptionStatus = "active" | "trialing" | "paused" | "cancelling" | "past_due";
export type BillingPeriod = "monthly" | "quarterly_upfront" | "quarterly_monthly" | "yearly_upfront" | "yearly_monthly";

/**
 * One live subscription of the person's company, as `GET /billing/account` answers it.
 * The worker parsed the marketplace's answer strictly and merged the AI budget in; these are the
 * camelCase names `api/client.ts` converts the wire to.
 */
export interface BillingAccountSubscription {
  /** Stripe subscription id. */
  id: string;
  kind: BillingSubscriptionKind;
  /** AI: the plan key (`pro`); talent: the plan row id (`"8141"`), matching the catalog variants. */
  planId: string;
  name: string;
  status: BillingSubscriptionStatus;
  period: BillingPeriod;
  priceMonthlyCents: number;
  renewsAt: string | null;
  pausedUntil: string | null;
  cancelsAt: string | null;
  nextInvoice: { amountCents: number } | null;
  availableTasks: number | null;
  paymentError: string | null;
  /** The company creator or this subscription's buyer; everyone else reads it only. */
  canManage: boolean;
  /** This person may cancel the plan here right now (the billing owner already folded `canManage` in). */
  canCancel: boolean;
  /** When `canCancel`: the day the plan would end if cancelled now (a commitment's end can be past `renewsAt`). */
  cancelEndsAt: string | null;
  /** Dedicated / 1-1: changed only through the account manager. */
  unmodifiable: boolean;
  /** The user's own AI plan: this period's spend, kept by Somic. `null` on every other row. */
  budget: { usedCents: number; limitCents: number; resetsAt: string | null } | null;
}

/** The person's default card at the billing owner; a purchase charges it again or replaces it. */
export interface BillingCard {
  /** What a purchase sends to charge this card again; `null` for a legacy card, which only a new card replaces. */
  paymentMethodId: string | null;
  brand: string;
  last4: string;
  expMonth: number;
  expYear: number;
}

/** The company's account manager at Awesomic. */
export interface BillingAccountManager {
  name: string;
  /** Their booking page (http(s)); `null` when they have none. */
  bookingUrl: string | null;
}

/** The company's bonus credits: each monthly talent-plan charge has `coverPercent` of it paid from `cents`. */
export interface BonusCredits {
  cents: number;
  /** 0..100. */
  coverPercent: number;
}

export interface BillingAccountResponse {
  /** Empty when the billing owner has no plans for this person yet. */
  subscriptions: BillingAccountSubscription[];
  card: BillingCard | null;
  /** The Awesomic web app's plans page, where every plan is managed; `null` when the billing owner holds no account. */
  manageUrl: string | null;
  accountManager: BillingAccountManager | null;
  /** `null` when the company has none left. */
  bonusCredits: BonusCredits | null;
}

/** The agent tier a talent price includes a seat of; the worker reads any other key as none. */
export type IncludedAgentPlanKey = "light";

export interface BillingCatalogResponse {
  trial?: {
    unavailable?: boolean;
    eligible: boolean;
    options: Array<{
      plan: "graphic_pack" | "all_in_one";
      priceCents: number;
      currency: string;
      updatesTotal: number;
      taskTypes: string[];
    }>;
  };
  agentPlans: { id: string; name: string; priceMonthlyCents: number; popular: boolean }[];
  talentPlans: {
    /** Canonical offering key (`graphic_pack`, `all_in_one`, `dedicated`, …). */
    key: string;
    name: string;
    monthly: { planId: string; priceMonthlyCents: number; includedAgentPlanKey?: IncludedAgentPlanKey | null } | null;
    quarterly: {
      planId: string;
      priceMonthlyCents: number;
      billedEveryMonths: number;
      commitmentMonths: number;
      includedAgentPlanKey?: IncludedAgentPlanKey | null;
    } | null;
    contactSales: boolean;
    popular: boolean;
  }[];
}

// One retry for a blip; the page offers its own "Try again" after that.

/** Every live AI and talent subscription of the signed-in person, from the billing owner. */
export async function getBillingAccount(): Promise<BillingAccountResponse> {
  const account = await request<BillingAccountResponse>("/billing/account", { retry: 1 });
  const manager = account.accountManager ?? null;
  return {
    ...account,
    manageUrl: httpUrlOrNull(account.manageUrl),
    accountManager: manager && { name: manager.name, bookingUrl: httpUrlOrNull(manager.bookingUrl) },
    // A worker from before the field sends none: checkout then shows no discount rather than a wrong one.
    bonusCredits: account.bonusCredits ?? null,
  };
}

/** The web app's cancel survey; `reason` is one of `TALENT_CANCEL_REASONS` (`lib/billing/talent-cancel`). */
export interface TalentCancelSurvey {
  reason: string;
  reasonDescription: string | null;
  /** 1..10. */
  wouldRecommend: number;
}

/**
 * Cancel a talent plan at its real end date, with the survey. Answers the plan's row as it
 * now stands (`cancelling`). Never retried: the billing owner is idempotent, but a refusal
 * is the person's to read, not to repeat.
 */
export async function cancelTalentPlan(
  subscriptionId: string,
  survey: TalentCancelSurvey,
): Promise<{ subscription: BillingAccountSubscription }> {
  return request<{ subscription: BillingAccountSubscription }>(
    `/billing/talent-plans/${encodeURIComponent(subscriptionId)}/cancel`,
    { method: "POST", body: { ...survey }, retry: false },
  );
}

/** What the billing owner sells today, with its prices. */
export async function getBillingCatalog(): Promise<BillingCatalogResponse> {
  return request<BillingCatalogResponse>("/billing/catalog", { retry: 1 });
}

/** Only an http(s) URL is trusted as a link. */
function httpUrlOrNull(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * Where a refused purchase says the user manages billing instead — the
 * Awesomic web app's plans page when a talent plan shares the Stripe customer
 * (`BILLING_MANAGED_IN_AWESOMIC`). Error bodies skip case conversion, so the
 * wire's `manage_url` is read as-is; only an http(s) URL is trusted as a link.
 */
export function billingManageUrl(error: unknown): string | null {
  if (!(error instanceof ApiError) || !error.body || typeof error.body !== "object") return null;
  return httpUrlOrNull((error.body as { manage_url?: unknown }).manage_url);
}

// In-app checkout (`/billing/setup-intent`, `/billing/purchase`, `/billing/promo`). The card
// goes from Stripe Elements straight to Stripe; these calls carry only its payment method id.
// None repeats itself: a purchase is keyed by its idempotency key, and the dialog decides
// what happens after a failure.

/** A SetupIntent on the person's billing customer, and the key Stripe loads with. */
export interface SetupIntentResponse {
  clientSecret: string;
  publishableKey: string;
}

/** The cart items the billing owner reports on. */
export type PurchaseItemKind = "talent_plan" | "ai_plan" | "team_agent_plans" | "credits";
export type PurchaseStatus = "succeeded" | "requires_action" | "partial" | "failed";
export type PurchaseItemStatus = "succeeded" | "requires_action" | "failed";
/** Why one item failed; `null` when the billing owner named no reason Somic knows. */
export type PurchaseItemError =
  | "card_declined"
  | "authentication_required"
  | "authentication_failed"
  | "purchase_in_progress"
  | "talent_not_allowed"
  | "stripe_unavailable"
  | "retry_mismatch"
  | "plan_unavailable"
  // The team item's own refusals.
  | "stale_plan_change"
  | "not_paying_owner";

export interface PurchaseItemResult {
  item: PurchaseItemKind;
  status: PurchaseItemStatus;
  error: PurchaseItemError | null;
}

export interface PurchaseResult {
  status: PurchaseStatus;
  /** Set only with `requires_action`: the payment the bank must approve next. */
  clientSecret: string | null;
  /** Only the items that have run: one paused on the bank leaves the rest out until confirmed. */
  results: PurchaseItemResult[];
}

/**
 * A team's agent plans in the cart: who ends up on which tier, nothing more.
 * The server prices it with the same planner its preview uses, so the client
 * never sends counts or amounts.
 */
export interface TeamAgentPlansItem {
  teamId: string;
  changes: Array<{ userId: string; tier: TeamPlanTier }>;
}

export interface PurchaseItems {
  aiPlanKey?: string;
  talentPlanId?: string;
  /** Bought alone or with a talent plan; never with an AI plan or credits. */
  teamAgentPlans?: TeamAgentPlansItem;
  creditsAmountCents?: number;
}

export interface PurchaseRequest {
  paymentMethodId: string;
  /** New for every cart; the same key only ever repeats the same cart. */
  idempotencyKey: string;
  items: PurchaseItems;
  promoCode?: string;
}

export interface PromoCheck {
  valid: boolean;
  percentOff: number | null;
  amountOffCents: number | null;
  /** Why the code was refused, in the billing owner's words. */
  reason: string | null;
}

/** Up to three Stripe objects and a talent subscription run behind one call. */
const PURCHASE_TIMEOUT_MS = 90_000;

export async function createSetupIntent(): Promise<SetupIntentResponse> {
  return request<SetupIntentResponse>("/billing/setup-intent", { method: "POST", retry: false });
}

export async function startPurchase(purchase: PurchaseRequest): Promise<PurchaseResult> {
  return request<PurchaseResult>("/billing/purchase", {
    method: "POST",
    body: { ...purchase },
    retry: false,
    timeout: PURCHASE_TIMEOUT_MS,
  });
}

/** Resume the cart after the bank's check; the billing owner reads the payment's outcome itself. */
export async function continuePurchase(idempotencyKey: string): Promise<PurchaseResult> {
  return request<PurchaseResult>("/billing/purchase/confirm", {
    method: "POST",
    body: { idempotencyKey },
    retry: false,
    timeout: PURCHASE_TIMEOUT_MS,
  });
}

/** The one plan a promo code is checked against: a talent plan row or an agent plan key. */
export type PromoPlanRef = { talentPlanId: string } | { agentPlanKey: string };

export async function checkPromo(code: string, plan: PromoPlanRef): Promise<PromoCheck> {
  return request<PromoCheck>("/billing/promo", { method: "POST", body: { code, ...plan }, retry: false });
}
