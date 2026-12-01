import type { ProviderAuthInput } from "@/agent/providers/provider.ts";
import { ProviderSubscriptionErrorCode } from "@/integrations/provider-subscription-contract.ts";
import type { AgentTurnFailureCause } from "@/shared/types/events.ts";
import { ProviderSubscriptionTurnError } from "./errors.ts";
import { classifyProviderSubscriptionFailure } from "./failure-classifier.ts";

type AuthSource = ProviderAuthInput["source"] | undefined;

/** The failure cause of a turn whose custom proxy refused the token it was connected with. */
const CUSTOM_PROXY_AUTH_REJECTED_CAUSE = "custom_proxy_auth_rejected" as const satisfies AgentTurnFailureCause;

/**
 * A custom proxy answering with an auth failure is the proxy refusing its
 * token, not the model provider refusing. It is classified with the same
 * classifier `runtime.ts` falls back to, so the transcript and the account
 * status cannot disagree about what happened.
 */
function isCustomProxyAuthFailure(authSource: AuthSource, message: string): boolean {
  return (
    authSource === "custom_proxy" &&
    classifyProviderSubscriptionFailure(message) === ProviderSubscriptionErrorCode.AuthExpired
  );
}

/**
 * The error a turn ends with when its proxy refused the token. It is typed so
 * `runtime.ts` marks the account from the code, not from prose: the Codex CLI
 * usually exits right after reporting the 401, and that exit error's text (a
 * stderr excerpt) carries no status to classify.
 */
export function customProxyAuthRejection(
  authSource: AuthSource,
  message: string,
): ProviderSubscriptionTurnError | null {
  return isCustomProxyAuthFailure(authSource, message)
    ? new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.AuthExpired)
    : null;
}

/**
 * How a failed custom-proxy turn ended, when the proxy refused its token. A
 * rejection the provider already reported decides it; the thrown error is
 * usually only the CLI exiting because of it.
 */
export function customProxyRejectionAfterThrow(
  authSource: AuthSource,
  reportedMessages: readonly string[],
  thrownMessage: string,
): ProviderSubscriptionTurnError | null {
  for (const message of reportedMessages) {
    const rejection = customProxyAuthRejection(authSource, message);
    if (rejection) return rejection;
  }
  return customProxyAuthRejection(authSource, thrownMessage);
}

/** The cause for an error row: the rejection read from its message, or already typed by the loop. */
export function customProxyRejectionCause(
  authSource: AuthSource,
  message: string,
  error?: unknown,
): typeof CUSTOM_PROXY_AUTH_REJECTED_CAUSE | null {
  const typed =
    authSource === "custom_proxy" &&
    error instanceof ProviderSubscriptionTurnError &&
    error.code === ProviderSubscriptionErrorCode.AuthExpired;
  return typed || isCustomProxyAuthFailure(authSource, message) ? CUSTOM_PROXY_AUTH_REJECTED_CAUSE : null;
}
