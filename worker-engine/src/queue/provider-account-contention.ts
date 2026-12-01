import { ProviderSubscriptionTurnError } from "@/agent/provider-auth/errors.ts";
import type { ActiveProviderAuthTurn } from "@/agent/provider-auth/runtime.ts";
import { ProviderSubscriptionErrorCode } from "@/integrations/provider-subscription-contract.ts";
import type { ProviderAuthSelectionRow } from "@/integrations/provider-subscription-store.ts";
import type { QueueDeferral, QueueDeferralReason } from "./types.ts";

export const PERSONAL_CODEX_CONTENTION_DEFER_REASON =
  "personal_codex_account_in_use" as const satisfies QueueDeferralReason;
export const PERSONAL_CODEX_CONTENTION_MAX_WAIT_MS = 30 * 60 * 1_000;
export const PERSONAL_CODEX_CONTENTION_RETRY_DELAY_MS = 5_000;
const PERSONAL_CODEX_CONTENTION_JITTER_STEP_MS = 250;
const PERSONAL_CODEX_CONTENTION_JITTER_STEPS = 5;

export type PersonalCodexContentionDecision =
  | {
      kind: "defer";
      error: ProviderSubscriptionTurnError;
      waitAgeMs: number;
      retryAt: Date;
    }
  | {
      kind: "terminal";
      error: ProviderSubscriptionTurnError;
      waitAgeMs: number;
    };

export class ProviderAccountContentionDeferredError extends Error {
  readonly retryAt: Date;
  readonly waitAgeMs: number;
  readonly providerError: ProviderSubscriptionTurnError;

  constructor(decision: Extract<PersonalCodexContentionDecision, { kind: "defer" }>) {
    super("Personal Codex account contention deferred");
    this.name = "ProviderAccountContentionDeferredError";
    this.retryAt = decision.retryAt;
    this.waitAgeMs = decision.waitAgeMs;
    this.providerError = decision.error;
  }
}

function accountInUseError(streamError: unknown, doneError: unknown): ProviderSubscriptionTurnError | null {
  for (const error of [streamError, doneError]) {
    if (error instanceof ProviderSubscriptionTurnError && error.code === ProviderSubscriptionErrorCode.AccountInUse) {
      return error;
    }
  }
  return null;
}

export function resolvePersonalCodexContention(input: {
  selection: ProviderAuthSelectionRow | null;
  streamError: unknown;
  doneError: unknown;
  activeProviderAuthTurn: ActiveProviderAuthTurn | boolean | null;
  aborted: boolean;
  nowMs: number;
  maxWaitMs: number;
  retryDelayMs: number;
  deferral?: QueueDeferral;
}): PersonalCodexContentionDecision | null {
  if (
    input.aborted ||
    input.activeProviderAuthTurn ||
    input.selection?.auth_source !== "user_subscription" ||
    input.selection.provider !== "codex"
  ) {
    return null;
  }
  const error = accountInUseError(input.streamError, input.doneError);
  if (!error) return null;

  const prior = input.deferral?.reason === PERSONAL_CODEX_CONTENTION_DEFER_REASON ? input.deferral : undefined;
  const firstDeferredAtMs = prior?.first_deferred_at.getTime() ?? input.nowMs;
  const waitAgeMs = Math.max(0, input.nowMs - firstDeferredAtMs);
  const maxWaitMs = Math.max(0, input.maxWaitMs);
  if (maxWaitMs === 0 || waitAgeMs >= maxWaitMs) {
    return { kind: "terminal", error, waitAgeMs };
  }

  const retryDelayMs = Math.max(1, input.retryDelayMs);
  const jitterMs =
    ((prior?.count ?? 0) % PERSONAL_CODEX_CONTENTION_JITTER_STEPS) * PERSONAL_CODEX_CONTENTION_JITTER_STEP_MS;
  const deadlineMs = firstDeferredAtMs + maxWaitMs;
  const retryAtMs = Math.min(deadlineMs, input.nowMs + retryDelayMs + jitterMs);
  return { kind: "defer", error, waitAgeMs, retryAt: new Date(retryAtMs) };
}
