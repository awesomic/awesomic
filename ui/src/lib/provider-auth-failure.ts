import type { AgentEventEnvelope } from "../api/agent-session";
import type { PersistedProviderAuthLifecycleEvent } from "../api/provider-auth-contract";
import type {
  PersistedProviderSubscriptionErrorCode,
  ProviderSubscriptionProvider,
} from "../api/provider-subscriptions";
import type { TaskConversationItem } from "../api/task-conversation";
import { CREDITS_NAME } from "./credits-name";

export const PROVIDER_LIMIT_SETTINGS_HREF = "/settings/models#ai-accounts";

export interface ProviderAuthFailureCopy {
  title: string;
  body: string;
  canTryAgain: boolean;
  canRetryWithStudio: boolean;
  settingsHref?: string;
}

const STUDIO_RETRY_ERROR_CODES = new Set<PersistedProviderSubscriptionErrorCode>([
  "auth_expired",
  "org_access_disabled",
  "account_in_use",
  "decrypt_failed",
  "materialize_failed",
  "selection_stale",
]);

/**
 * Whether a provider limit is still the chat's latest outcome. A user message
 * after it means the person already wrote again, and a later failure with
 * another code means a newer turn ended differently, so in both cases that
 * limit no longer describes the chat.
 */
export function hasUnansweredProviderLimit(envelopes: readonly AgentEventEnvelope[]): boolean {
  for (let index = envelopes.length - 1; index >= 0; index -= 1) {
    const payload = envelopes[index]?.content;
    if (payload?.type === "message" && payload.role === "user") return false;
    if (payload?.type === "lifecycle" && payload.status === "error" && payload.errorCode) {
      return payload.errorCode === "provider_limit";
    }
  }
  return false;
}

/**
 * Whether a failed turn's lifecycle row is drawn as the provider-auth card. A
 * provider limit and a refused sign-in are explained by the provider's own error
 * row instead. The live list and the history list both use this rule.
 */
export function drawsProviderAuthFailureCard(payload: {
  status?: string | undefined;
  errorCode?: string | undefined;
}): boolean {
  return (
    payload.status === "error" &&
    payload.errorCode !== undefined &&
    payload.errorCode !== "provider_limit" &&
    payload.errorCode !== "auth_expired"
  );
}

/**
 * The history row of a failed turn as the envelope the card reads: the same
 * fields the live stream carried, so both lists draw one card from one copy.
 */
export function providerAuthFailureEnvelopeFromHistory(
  item: Extract<TaskConversationItem, { type: "lifecycle" }>,
): AgentEventEnvelope | null {
  const failure = item.providerAuthFailure;
  if (!failure || !drawsProviderAuthFailureCard({ status: item.status, errorCode: failure.errorCode })) return null;
  return {
    id: item.id,
    sessionId: failure.sessionId,
    seq: item.seq,
    role: "system",
    messageType: "lifecycle",
    content: {
      type: "lifecycle",
      status: item.status,
      errorCode: failure.errorCode,
      provider: failure.provider,
      ...(failure.authSource ? { authSource: failure.authSource } : {}),
      ...(failure.accountId ? { accountId: failure.accountId } : {}),
    },
    parentId: failure.parentId,
    subagentId: null,
    createdAt: item.createdAt,
  };
}

export function providerAuthRetryIdempotencyKey(source: "personal" | "studio", sourceMessageId: string): string {
  return `provider-auth-retry:${source}:${sourceMessageId}`;
}

/**
 * Renders a durable transcript row, so it takes the persisted code union rather
 * than the live one — a chat can contain a code whose feature has since been
 * retired. A retired code has no copy by design: there is nothing the reader can
 * act on, so the card is not rendered at all. Connect-time codes have none either:
 * they are answered in the connect dialogs and no turn ends with them. Any code a
 * turn can end with needs copy, or the chat shows a bare `Failed` badge.
 */
export function providerAuthFailureCopy(
  code: PersistedProviderSubscriptionErrorCode,
  provider: ProviderSubscriptionProvider | undefined,
  isOwner: boolean,
  _event?: PersistedProviderAuthLifecycleEvent,
  /** The owner's own label for the account a terms refusal names; never shown to anyone else. */
  ownerAccountLabel?: string | null,
): ProviderAuthFailureCopy | null {
  if (!provider) return null;
  const providerName = provider === "claude" ? "Claude" : "Codex";
  const account = isOwner ? `Your ${providerName} account` : `A personal ${providerName} account`;
  const base = {
    canTryAgain: true,
    canRetryWithStudio: STUDIO_RETRY_ERROR_CODES.has(code),
  };
  switch (code) {
    case "provider_limit": {
      const limitName = provider === "claude" ? "Claude Code" : "Codex";
      return {
        title: `Your ${limitName} account reached its provider limit.`,
        body: "Write again to continue on your next ready account. If this is your only one, write again once the limit resets.",
        canTryAgain: false,
        canRetryWithStudio: false,
        settingsHref: PROVIDER_LIMIT_SETTINGS_HREF,
      };
    }
    // The account's organization turned Claude Code off for subscription sign-in, so
    // the same account fails every turn until its admin turns it back on. The worker
    // parks it, so a plain retry would not reuse it either; credits are the one-click way on.
    case "org_access_disabled":
      return {
        title: `${account}'s organization blocks ${provider === "claude" ? "Claude Code" : "Codex"}`,
        body: isOwner
          ? `Connect a different ${providerName} account in Agent Settings, or retry this turn with ${CREDITS_NAME}.`
          : `Its owner can connect a different ${providerName} account in Agent Settings, or you can retry this turn with ${CREDITS_NAME}.`,
        canTryAgain: false,
        canRetryWithStudio: true,
        settingsHref: PROVIDER_LIMIT_SETTINGS_HREF,
      };
    case "account_in_use":
      return {
        title: `${account} is already in use`,
        body: "Awesomic waited for the account, but it stayed busy. This turn stopped without switching accounts.",
        ...base,
      };
    case "auth_expired":
      return { title: `${account} needs to reconnect`, body: "The saved provider session expired.", ...base };
    case "decrypt_failed":
      return {
        title: `${account} needs attention`,
        body: "Awesomic could not open the saved login securely.",
        ...base,
      };
    case "materialize_failed":
      return { title: `${account} could not start`, body: "Awesomic could not prepare the provider login.", ...base };
    case "disconnected_mid_turn":
      return {
        title: `${account} was disconnected`,
        body: "The running turn was cancelled. Send the request again to use current routing.",
        canTryAgain: true,
        canRetryWithStudio: false,
      };
    case "selection_stale":
      return {
        title: `${account} changed before launch`,
        body: `Send the request again so Awesomic can make a fresh account selection, or retry once with ${CREDITS_NAME}.`,
        canTryAgain: true,
        canRetryWithStudio: true,
      };
    case "feature_disabled":
    case "provider_disabled":
      return {
        title: `${providerName} personal accounts are unavailable`,
        body: "Send the request again to use current Awesomic routing.",
        canTryAgain: true,
        canRetryWithStudio: false,
      };
    // Only a turn whose credential would land on a persistent project runner asks
    // for the current terms (`requiredProviderRiskAckVersion` in the worker); the
    // owner accepts them in Agent Settings and writes again. The turn is about the
    // first account in the owner's order, and it never moves to another one, so
    // the owner sees which account to review.
    case "risk_ack_required":
      return {
        title: `${isOwner && ownerAccountLabel ? `Your ${ownerAccountLabel}` : account} needs updated terms`,
        body: "Review the disclosure in Agent Settings before using this account again.",
        canTryAgain: false,
        canRetryWithStudio: false,
        settingsHref: PROVIDER_LIMIT_SETTINGS_HREF,
      };
    // Every turn re-checks the custom proxy's address (`runtime.ts`), and the
    // account stays connected when that check fails, so only the owner can fix it.
    case "proxy_url_invalid":
      return {
        title: `${isOwner ? "Your" : "A personal"} ${providerName} custom proxy could not be reached`,
        body: "Its address no longer leads to a public server. Open Agent Settings and connect the custom proxy again with a working address.",
        canTryAgain: false,
        canRetryWithStudio: false,
        settingsHref: PROVIDER_LIMIT_SETTINGS_HREF,
      };
    case "connect_validation_failed":
    case "device_flow_expired":
    case "device_flow_cancelled":
    case "device_flow_unavailable":
    case "proxy_validation_failed":
    case "team_provider_blocked":
      return null;
    // Retired: the per-turn cleanup quarantine was removed in 55cee4cd05. Older
    // transcripts still carry the code, and there is no action left to offer.
    case "cleanup_failed":
      return null;
    default: {
      const _never: never = code;
      return _never;
    }
  }
}
