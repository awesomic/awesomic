import {
  PROVIDER_SUBSCRIPTION_ERROR_COPY,
  PROVIDER_SUBSCRIPTION_MIN_RISK_ACK_VERSION,
  PROVIDER_SUBSCRIPTION_RISK_ACK_VERSION,
  type ProviderSubscriptionAccount,
  type ProviderSubscriptionErrorCode,
  type ProviderSubscriptionProvider,
} from "../../api/provider-subscriptions";
import { CREDITS_NAME, HOSTING_COPY } from "../../lib/credits-name";

export const PROVIDER_LABELS: Record<ProviderSubscriptionProvider, string> = {
  claude: "Claude",
  codex: "Codex",
};

export const PROVIDER_APP_LABELS: Record<ProviderSubscriptionProvider, string> = {
  claude: "Claude Code",
  codex: "Codex",
};

export const PROVIDER_STATUS_LABELS = {
  ready: "Connected",
  attention: "Needs attention",
  disabled: "Disabled",
} as const;

export const CLAUDE_SETUP_COMMAND = "claude setup-token";
export const CLAUDE_ACCEPTED_TIERS = "Claude Pro, Max, Team, or Enterprise";
const CLAUDE_SETUP_TOKEN_PREFIX = "sk-ant-oat01-";
const CLAUDE_SETUP_TOKEN_MAX_CHARS = 4_096;
const CLAUDE_SETUP_TOKEN_MIN_CHARS = CLAUDE_SETUP_TOKEN_PREFIX.length + 16;
const CLAUDE_SETUP_TOKEN_PATTERN = /^sk-ant-oat01-[A-Za-z0-9_-]+$/;

export const PROVIDER_SUBSCRIPTION_RISK_SUMMARY = [
  "Used only for agent turns you start",
  "Model usage comes from your provider plan",
  "Temporarily available to trusted software during your turns",
] as const;

export const PROVIDER_SUBSCRIPTION_RISK_DISCLOSURE: readonly string[] = HOSTING_COPY.subscriptionRiskDisclosure;

export const PROVIDER_CUSTOM_PROXY_RISK_SUMMARY = [
  "Requests from your Studio computer go to the proxy you configure, with your token.",
  "Studio stores the token encrypted and does not validate what the proxy does upstream.",
  "Only you can select this connection; disconnecting deletes the token.",
] as const;

/** Mirrors the backend minimum: shorter tokens would slip past known-secret redaction. */
export const CUSTOM_PROXY_TOKEN_MIN_LENGTH = 8;

const PRIVATE_OR_RESERVED_IPV4_PATTERN =
  /^(0\.|10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|2[2-5]\d\.)/;

/**
 * Client-side pre-check that mirrors the backend rule: https only, and never a
 * localhost, private, or reserved address (the CLI runs on Studio's computer,
 * not the user's). The backend remains the authority.
 */
export function isValidCustomProxyBaseUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.startsWith("[")) return false;
  return !PRIVATE_OR_RESERVED_IPV4_PATTERN.test(host);
}

function normalizeProxyBaseUrl(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, "");
  try {
    const url = new URL(trimmed);
    url.hostname = url.hostname.toLowerCase();
    return url.toString().replace(/\/+$/, "");
  } catch {
    return trimmed;
  }
}

/** True when two proxy base URLs point at the same root (trimmed, host lowercased, trailing slashes ignored). */
export function sameProxyBaseUrl(left: string, right: string): boolean {
  return normalizeProxyBaseUrl(left) === normalizeProxyBaseUrl(right);
}

type ProviderAccountHint = {
  message: string;
  action: "reconnect" | "wait" | "review" | null;
};

export function providerAccountHint(
  account: ProviderSubscriptionAccount,
  options?: { blocked?: boolean; disconnectOnly?: boolean },
): ProviderAccountHint {
  const hint = withUpdatedTermsReview(account, accountHint(account, options));
  // A team-blocked provider's row offers Disconnect and nothing else, so a hint
  // that asks the person to reconnect, review, wait or reorder points at a
  // control that is not there.
  if (options?.disconnectOnly && hint.action !== null) {
    return { message: "Your team doesn't allow this provider. You can only disconnect this account.", action: null };
  }
  return hint;
}

/**
 * An account acknowledged under an older, still-accepted disclosure keeps its
 * normal status line (it still runs turns) and gains the "Review updated terms"
 * action whenever the row's action slot renders no control (`null`, or "wait"
 * for a provider limit). "reconnect" keeps the slot: its dialog carries the terms.
 */
function withUpdatedTermsReview(account: ProviderSubscriptionAccount, hint: ProviderAccountHint): ProviderAccountHint {
  return account.riskAckVersion < PROVIDER_SUBSCRIPTION_RISK_ACK_VERSION &&
    (hint.action === null || hint.action === "wait")
    ? { ...hint, action: "review" }
    : hint;
}

function accountHint(account: ProviderSubscriptionAccount, options?: { blocked?: boolean }): ProviderAccountHint {
  if (account.riskAckVersion < PROVIDER_SUBSCRIPTION_MIN_RISK_ACK_VERSION) {
    return { message: PROVIDER_SUBSCRIPTION_ERROR_COPY.risk_ack_required, action: "review" };
  }
  if (account.status === "disabled") {
    return {
      message: `Disabled for agent turns. ${CREDITS_NAME} are used if no other eligible personal account is available.`,
      action: null,
    };
  }
  const code = account.lastErrorCode as ProviderSubscriptionErrorCode | null;
  if (!code) {
    // A provider the person switched off makes readiness a lie: the notice above
    // carries the reason, so this line must not promise the next turn uses it.
    // A real last-used timestamp stays — it is history, not a promise.
    if (options?.blocked && !account.lastUsedAt) {
      return { message: "Connected, but turns cannot use it right now", action: null };
    }
    return account.lastUsedAt
      ? { message: `Last used ${new Date(account.lastUsedAt).toLocaleString()}`, action: null }
      : { message: "Ready for your next agent turn", action: null };
  }
  if (code === "provider_limit") return { message: PROVIDER_SUBSCRIPTION_ERROR_COPY[code], action: "wait" };
  // A proxy relaying the organization block is parked like an account, but its row has no
  // Reconnect, and the account behind it is the proxy owner's to change.
  if (code === "org_access_disabled" && account.connectionKind === "custom_proxy") {
    return {
      message:
        "The account behind this proxy belongs to an organization that blocks Claude Code. Disconnect this proxy and connect one whose account can use Claude Code.",
      action: null,
    };
  }
  if (code === "auth_expired" || code === "decrypt_failed" || code === "connect_validation_failed") {
    // A proxy has no reconnect flow: the only remedy is a fresh token, so say so instead of
    // pointing at a control the row does not render.
    if (account.connectionKind === "custom_proxy") {
      if (code === "auth_expired") {
        return {
          message:
            "The proxy refused this token on its last turn. If the next turn fails the same way, disconnect this proxy and connect it again with a new token.",
          action: null,
        };
      }
      return {
        message: `${PROVIDER_SUBSCRIPTION_ERROR_COPY[code]} Disconnect this proxy and connect it again with a new token.`,
        action: null,
      };
    }
    return { message: PROVIDER_SUBSCRIPTION_ERROR_COPY[code], action: "reconnect" };
  }
  return {
    message: PROVIDER_SUBSCRIPTION_ERROR_COPY[code] ?? "This account needs attention.",
    action: account.status === "attention" ? "reconnect" : null,
  };
}

export function isValidClaudeSetupToken(value: string): boolean {
  const trimmed = value.trim();
  return (
    CLAUDE_SETUP_TOKEN_PATTERN.test(trimmed) &&
    trimmed.length >= CLAUDE_SETUP_TOKEN_MIN_CHARS &&
    trimmed.length <= CLAUDE_SETUP_TOKEN_MAX_CHARS
  );
}

export function deviceFlowSecondsRemaining(expiresAt: number, now = Date.now()): number {
  return Math.max(0, Math.ceil((expiresAt - now) / 1_000));
}

export const DEVICE_FLOW_MAX_CONSECUTIVE_FAILURES = 3;

export type DeviceFlowPollErrorAction = "retry" | "expired" | "cancelled" | "unavailable" | "terminal";

export function deviceFlowPollErrorAction(
  code: ProviderSubscriptionErrorCode | null,
  httpStatus: number | null,
  priorFailures: number,
): DeviceFlowPollErrorAction {
  if (code === "device_flow_expired") return "expired";
  if (code === "device_flow_cancelled") return "cancelled";
  if (code === "device_flow_unavailable") return "unavailable";
  if (httpStatus !== null && httpStatus >= 400 && httpStatus < 500) return "terminal";
  return priorFailures + 1 < DEVICE_FLOW_MAX_CONSECUTIVE_FAILURES ? "retry" : "terminal";
}
