// Not in the open-source edition. Private source: same path.
// The open-source edition sells nothing: no billing service is ever built, so core callers only
// see `billingService === undefined` and take their free branch. Types carry only what core callers
// read (plan § Code transfer rule 3).

// biome-ignore lint/suspicious/noExplicitAny: hidden type (plan § Code transfer rule 3).
export type QuotaResult = any;
// biome-ignore lint/suspicious/noExplicitAny: hidden type (plan § Code transfer rule 3).
export type QuotaBlockReason = any;
// biome-ignore lint/suspicious/noExplicitAny: hidden type (plan § Code transfer rule 3).
export type SubscriptionInfo = any;
// biome-ignore lint/suspicious/noExplicitAny: hidden type (plan § Code transfer rule 3).
export type PersonalBudget = any;
// biome-ignore lint/suspicious/noExplicitAny: hidden type (plan § Code transfer rule 3).
export type MemberSpendLimit = any;
// biome-ignore lint/suspicious/noExplicitAny: hidden type (plan § Code transfer rule 3).
export type TeamBudget = any;
// biome-ignore lint/suspicious/noExplicitAny: hidden type (plan § Code transfer rule 3).
export type QuotaVerdict = any;

/** The methods core callers read. */
export interface BillingService {
  checkQuota(
    userId: string,
    teamId?: string | null,
    transactionClient?: unknown,
    options?: unknown,
  ): Promise<QuotaResult>;
  getCurrentSubscription(...args: unknown[]): Promise<SubscriptionInfo | null>;
  toCreditSpendUsd(rawCostUsd: number, decimals?: number): number;
  getCreditBalance(userId: string): Promise<number>;
  getPersonalBudget(userId: string): Promise<PersonalBudget | null>;
  recordTopup(...args: unknown[]): Promise<unknown>;
  readQuotaVerdict(userId: string, teamId: string | null): Promise<QuotaVerdict>;
  getTeamMemberSpendLimits(teamId: string, userId?: string): Promise<Map<string, MemberSpendLimit>>;
  getTeamBudgets(teamIds: readonly string[]): Promise<Map<string, TeamBudget>>;
  setMemberSpendLimit(teamId: string, userId: string, limitUsd: number | null): Promise<boolean>;
}
