import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import { studioProviderBillingRefusal } from "@/agent/provider-auth/studio-provider-billing.ts";
import type { QuotaBlockReason, QuotaResult } from "@/billing/billing-service.ts";
import { memberQuotaMessage } from "@/billing/member-plan-quota.ts";
import { WorkerError } from "@/shared/index.ts";
import { createLogger, type Logger } from "@/shared/logger.ts";

export const MANUAL_COMPACTION_COOLDOWN_WINDOW_SEC = 60;
export const MANUAL_COMPACTION_USER_COOLDOWN_KEY_PREFIX = "manual-compaction:user:";
export const MANUAL_COMPACTION_SESSION_COOLDOWN_KEY_PREFIX = "manual-compaction:session:";
export const BILLING_UNAVAILABLE_ERROR_NAME = "BillingUnavailable";
export const BILLING_UNAVAILABLE_CODE = "BILLING_UNAVAILABLE";
export const BILLING_UNAVAILABLE_MESSAGE = "Billing is not configured for this environment.";

type CooldownScope = "user" | "session";
type CheckQuota = (userId: string, teamId?: string | null) => Promise<QuotaResult>;
const SAFE_ERROR_NAMES = new Set([
  "AbortError",
  "Error",
  "MaxRetriesPerRequestError",
  "RedisSocketError",
  "ReplyError",
]);
const SAFE_ERROR_CODES = new Set([
  "CONNECTION_BROKEN",
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "NR_CLOSED",
  "READONLY",
]);

/** One admitted manual compaction: the cooldown it holds, owned by its own token. */
export interface ManualCompactionAdmission {
  /**
   * Hand back this admission's cooldown, for an attempt that spent nothing:
   * Studio's own provider refused it before any work ran. The cooldown bounds
   * spend, so it must not hold a person who was never served. A key that
   * expired and was taken by a newer admission is left in place.
   */
  release(): Promise<void>;
}

export interface ManualCompactionPolicy {
  authorize(input: {
    userId: string;
    teamId: string | null;
    projectId?: string | null;
    sessionId: string;
  }): Promise<ManualCompactionAdmission>;
}

/**
 * Delete each key that still holds this admission's token. Atomic, because
 * the 60 s window can lapse inside the 90 s summary: a newer admission may own
 * the key by the time this one lets go.
 */
const RELEASE_OWNED_COOLDOWNS = `local released = 0
for _, key in ipairs(KEYS) do
  if redis.call("GET", key) == ARGV[1] then released = released + redis.call("DEL", key) end
end
return released`;

export class ManualCompactionRateLimitError extends WorkerError {
  constructor(public readonly retryAfterSeconds: number) {
    super(`Manual compaction is rate limited. Try again in ${retryAfterSeconds}s.`, "RATE_LIMITED", 429);
  }

  override toJSON(): Record<string, unknown> {
    return { ...super.toJSON(), retry_after_seconds: this.retryAfterSeconds };
  }

  toResponse(): Response {
    return new Response(JSON.stringify(this.toJSON()), {
      status: this.statusCode,
      headers: {
        "Content-Type": "application/json",
        "Retry-After": String(this.retryAfterSeconds),
      },
    });
  }
}

export class ManualCompactionBillingUnavailableError extends WorkerError {
  constructor() {
    super(BILLING_UNAVAILABLE_MESSAGE, BILLING_UNAVAILABLE_CODE, 503);
    this.name = BILLING_UNAVAILABLE_ERROR_NAME;
  }
}

const STUDIO_PROVIDER_UNAVAILABLE_CODE = "COMPACTION_STUDIO_PROVIDER_UNAVAILABLE";
/**
 * Compaction's reading of the turn copy for the same cause
 * (`STUDIO_PROVIDER_UNAVAILABLE_PUBLIC_MESSAGE`): Studio's side, not the
 * person's account. It drops "try another model": the summary model is
 * Studio's, so switching the chat's model would not help.
 */
const STUDIO_PROVIDER_UNAVAILABLE_MESSAGE =
  "Context compaction is unavailable right now because of a problem on Studio's side. Nothing is wrong with your account. Please try again later.";

/**
 * Studio's own Anthropic account refused the summary because it ran out of
 * money. The summarizer always runs on Studio's key (`summarize-transcript.ts`),
 * never the session's provider connection, so this is the outage a turn reports
 * as `studio_provider_billing_exhausted`: not the person's billing (402) and not
 * a crash (500). 503 is the answer the other "Studio could not run this" errors
 * give (`BillingUnavailable`, a route refusal).
 */
export class ManualCompactionStudioProviderUnavailableError extends WorkerError {
  constructor() {
    super(STUDIO_PROVIDER_UNAVAILABLE_MESSAGE, STUDIO_PROVIDER_UNAVAILABLE_CODE, 503);
  }

  /**
   * Answered by the route itself, as the rate limit is: the classifier already
   * filed this outage's one Sentry Issue, so the request error handler must not
   * file a second one for the same refusal.
   */
  toResponse(): Response {
    return new Response(JSON.stringify(this.toJSON()), {
      status: this.statusCode,
      headers: { "Content-Type": "application/json" },
    });
  }
}

/**
 * The typed answer for a summarizer failure that is Studio's account refusing
 * for money, or null for anything else. The provider's words are matched by the
 * turn path's own classifier, which also files the outage alert, so call it
 * once per failed request. A `WorkerError` already carries its own answer.
 */
export function studioBillingCompactionError(
  error: unknown,
  facts: { sessionId: string; model: string },
): ManualCompactionStudioProviderUnavailableError | null {
  if (!(error instanceof Error) || error instanceof WorkerError) return null;
  const cause = studioProviderBillingRefusal("studio", error.message, {
    provider: "claude",
    model: facts.model,
    session_id: facts.sessionId,
  });
  return cause ? new ManualCompactionStudioProviderUnavailableError() : null;
}

/**
 * The 402 answer for a refused quota check, carrying why it refused.
 *
 * `name` stays "WorkerError" on purpose: `toJSON` puts it on the wire as
 * `error`, and that body is what clients already read.
 */
export class QuotaRefusedError extends WorkerError {
  readonly blockReason: QuotaBlockReason | null;

  constructor(quota: QuotaResult) {
    super(quotaExceededMessage(quota), "BILLING_QUOTA_EXCEEDED", 402);
    this.blockReason = quota.blockReason ?? null;
  }
}

export function quotaRefusedError(quota: QuotaResult): QuotaRefusedError {
  return new QuotaRefusedError(quota);
}

export function quotaExceededMessage(quota: QuotaResult): string {
  // A per-member team refuses a person, not a pool, so the pooled-balance
  // sentence below would be wrong. `QuotaResult` carries no renewal date, so
  // the copy falls back to "at the end of the period".
  if (quota.blockReason === "no_plan" || quota.blockReason === "plan_budget_used") {
    return memberQuotaMessage(quota.blockReason, null) as string;
  }
  if (quota.blockReason === "trial_daily_used") {
    return "You've used today's free trial allowance. It refills when your next trial day starts, or choose a plan to keep going now.";
  }
  if (quota.blockReason === "user_monthly_cap_exhausted") {
    const cap = quota.userCap == null ? "the monthly cap" : `$${quota.userCap.toFixed(2)}`;
    return `Monthly user usage limit reached (${quota.used.toFixed(2)} of ${cap}).`;
  }
  if (quota.blockReason === "personal_budget_exhausted") {
    return "Your spending limit in this team is used up. Ask your team owner to raise it.";
  }
  if (quota.blockReason === "team_budget_exhausted" && quota.teamBudgetUsd !== undefined) {
    // Set by Awesomic, not bought: the team's owner is who can get it raised.
    return `Your team's budget is used up ($${quota.teamUsed.toFixed(2)} of $${quota.teamBudgetUsd.toFixed(2)}). Your team owner can ask Awesomic to raise it.`;
  }
  // A refusal carrying no reason is the personal path: every team refusal names
  // one. The team sentence must not be the fallback for it — it quotes a team
  // the user may not have, and quotes `teamUsed`, which the personal branch of
  // `computeQuotaResult` never fills, so a solo account that spent $9 of its $10
  // was told "0.00 of $10.00".
  const team = quota.blockReason === "team_budget_exhausted";
  // A zero limit means the budget is absent, not spent: no plan, no credits, or
  // a plan that lapsed. "Exhausted" sends the reader hunting for money that was
  // never there — say what is missing and who can close the gap: on a team that
  // is the owner, not every member who reads this.
  if (quota.effectiveLimit <= 0) {
    return team
      ? "This team has no billing budget: the team owner can add a plan or credits to start generating."
      : "This account has no billing budget: add a plan or credits to start generating.";
  }
  const spent = (team ? quota.teamUsed : quota.used).toFixed(2);
  const limit = quota.effectiveLimit.toFixed(2);
  return team
    ? `Team billing balance exhausted (${spent} of $${limit}).`
    : `Billing balance exhausted (${spent} of $${limit}).`;
}

function safeErrorFields(error: unknown): { error_name: string; error_code?: string } {
  const record = error && typeof error === "object" ? (error as Record<string, unknown>) : {};
  const errorName = typeof record.name === "string" && SAFE_ERROR_NAMES.has(record.name) ? record.name : "UnknownError";
  return {
    error_name: errorName,
    ...(typeof record.code === "string" && SAFE_ERROR_CODES.has(record.code) ? { error_code: record.code } : {}),
  };
}

function cooldownKey(scope: CooldownScope, id: string): string {
  const prefix =
    scope === "user" ? MANUAL_COMPACTION_USER_COOLDOWN_KEY_PREFIX : MANUAL_COMPACTION_SESSION_COOLDOWN_KEY_PREFIX;
  return `${prefix}${id}`;
}

async function acquireCooldown(
  redis: Redis,
  key: string,
  token: string,
  scope: CooldownScope,
  logger: Pick<Logger, "warn">,
): Promise<boolean> {
  try {
    return (await redis.call("SET", key, token, "NX", "EX", MANUAL_COMPACTION_COOLDOWN_WINDOW_SEC)) === "OK";
  } catch (error: unknown) {
    logger.warn("manual compaction cooldown failed open", {
      operation: `${scope}_set`,
      ...safeErrorFields(error),
    });
    return true;
  }
}

async function retryAfterSeconds(redis: Redis, keys: readonly [string, string]): Promise<number> {
  try {
    const ttls = await Promise.all(keys.map((key) => redis.ttl(key)));
    const positive = ttls.map((ttl) => Math.floor(ttl)).filter((ttl) => Number.isFinite(ttl) && ttl > 0);
    return positive.length > 0 ? Math.max(...positive) : MANUAL_COMPACTION_COOLDOWN_WINDOW_SEC;
  } catch {
    return MANUAL_COMPACTION_COOLDOWN_WINDOW_SEC;
  }
}

export function createManualCompactionPolicy(input: {
  redis: Redis;
  checkQuota: CheckQuota;
  logger?: Pick<Logger, "warn">;
}): ManualCompactionPolicy {
  if (typeof input.checkQuota !== "function") {
    throw new TypeError("Manual compaction quota enforcement is required");
  }
  const logger = input.logger ?? createLogger("manual-compaction-policy");
  return {
    async authorize({ userId, teamId, sessionId }) {
      const quota = await input.checkQuota(userId, teamId);
      if (!quota.allowed) throw quotaRefusedError(quota);

      const userKey = cooldownKey("user", userId);
      const sessionKey = cooldownKey("session", sessionId);
      const token = randomUUID();
      if (!(await acquireCooldown(input.redis, userKey, token, "user", logger))) {
        throw new ManualCompactionRateLimitError(await retryAfterSeconds(input.redis, [userKey, sessionKey]));
      }
      if (!(await acquireCooldown(input.redis, sessionKey, token, "session", logger))) {
        throw new ManualCompactionRateLimitError(await retryAfterSeconds(input.redis, [userKey, sessionKey]));
      }
      return {
        async release() {
          try {
            await input.redis.eval(RELEASE_OWNED_COOLDOWNS, 2, userKey, sessionKey, token);
          } catch (error: unknown) {
            // The keys expire on their own within the window; a failed release
            // only keeps the ordinary cooldown.
            logger.warn("manual compaction cooldown release failed", {
              operation: "release",
              ...safeErrorFields(error),
            });
          }
        },
      };
    },
  };
}
