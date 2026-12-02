import { isRunnerRuntimeProvider, type RuntimeBackendKind } from "@/runtime/runtime-wire.ts";
import { instanceDefaults } from "@/shared/instance-defaults.ts";

export const PROVIDER_SUBSCRIPTION_ACCOUNTS_ENABLED_ENV = "PROVIDER_SUBSCRIPTION_ACCOUNTS_ENABLED";
export const CLAUDE_SUBSCRIPTION_AUTH_ENABLED_ENV = "CLAUDE_SUBSCRIPTION_AUTH_ENABLED";
export const CODEX_SUBSCRIPTION_AUTH_ENABLED_ENV = "CODEX_SUBSCRIPTION_AUTH_ENABLED";
export const PROVIDER_SUBSCRIPTION_HOST_SINGLE_WORKER_ATTESTED_ENV =
  "PROVIDER_SUBSCRIPTION_HOST_SINGLE_WORKER_ATTESTED";
export const CODEX_DEVICE_VERIFICATION_ORIGIN = "https://auth.openai.com";

/**
 * The CURRENT disclosure version: what Agent Settings shows, what the browser
 * sends, and what every new connection or re-acknowledgement records. Raising it
 * never makes an older acknowledgement unusable by itself — where an
 * acknowledgement is required is `requiredProviderRiskAckVersion`'s decision.
 */
export const PROVIDER_SUBSCRIPTION_RISK_ACK_VERSION = 2;

/**
 * The oldest acknowledgement Studio still accepts and still runs: version 1
 * describes every placement where a personal credential lives only for the
 * turn (a per-turn Vercel Sandbox, the worker host). A tab still on the v1
 * bundle acknowledges this version, and it is recorded as such.
 */
export const PROVIDER_SUBSCRIPTION_MIN_RISK_ACK_VERSION = 1;

/** Whether a browser may acknowledge this version: any published one, from the oldest accepted to the current. */
export function isPublishedProviderRiskAckVersion(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= PROVIDER_SUBSCRIPTION_MIN_RISK_ACK_VERSION &&
    value <= PROVIDER_SUBSCRIPTION_RISK_ACK_VERSION
  );
}

/**
 * Version 2 names the persistent project runner (the cloud runner; DigitalOcean while it
 * still exists): the credential materializes on a computer that outlives the turn.
 * Pinned on its own, so a later disclosure bump cannot widen it by accident.
 */
const PROVIDER_SUBSCRIPTION_RUNNER_RISK_ACK_VERSION = 2;

/**
 * The acknowledgement a personal credential needs before it materializes on
 * this placement. Only a persistent project runner requires version 2; every
 * other placement keeps version 1, so a disclosure bump can never refuse every
 * connected owner at once (the 2026-11-29 incident, #5371).
 */
export function requiredProviderRiskAckVersion(runtimeKind: RuntimeBackendKind): number {
  return isRunnerRuntimeProvider(runtimeKind)
    ? PROVIDER_SUBSCRIPTION_RUNNER_RISK_ACK_VERSION
    : PROVIDER_SUBSCRIPTION_MIN_RISK_ACK_VERSION;
}

export const PROVIDER_SUBSCRIPTION_PROVIDERS = ["claude", "codex"] as const;
export type ProviderSubscriptionProvider = (typeof PROVIDER_SUBSCRIPTION_PROVIDERS)[number];

export const PROVIDER_SUBSCRIPTION_STATUSES = ["ready", "attention", "disabled", "revoked"] as const;
export type ProviderSubscriptionStatus = (typeof PROVIDER_SUBSCRIPTION_STATUSES)[number];

export const PROVIDER_AUTH_SOURCES = ["user_subscription", "custom_proxy", "studio"] as const;
export type ProviderAuthSource = (typeof PROVIDER_AUTH_SOURCES)[number];

/**
 * The sources a person's own connection funds, admitted by name. A terminal
 * failure on one of them is attributed to that connection and may be retried on
 * Studio credits; a new source stays Studio-funded for both until added here.
 */
export const PERSONAL_PROVIDER_AUTH_SOURCES = [
  "user_subscription",
  "custom_proxy",
] as const satisfies readonly ProviderAuthSource[];

/** A real provider usage-window reset, in unix seconds: never before 2000 or after 2100. */
export function isProviderResetUnixSeconds(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 946_684_800 && (value as number) <= 4_102_444_800;
}

/** One subscription usage window on the wire: integer percent used, window length in minutes, unix-seconds reset. */
export interface ProviderRateLimitWindow {
  used_percent: number;
  window_duration_mins: number;
  resets_at: number;
}

/** A subscription's short window (`primary`, the 5-hour one) and long window (`secondary`, the weekly one). */
export interface ProviderUsageWindows {
  primary: ProviderRateLimitWindow | null;
  secondary: ProviderRateLimitWindow | null;
}

export function isProviderRateLimitWindow(value: unknown): value is ProviderRateLimitWindow {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const window = value as Record<string, unknown>;
  return (
    Number.isInteger(window.used_percent) &&
    (window.used_percent as number) >= 0 &&
    (window.used_percent as number) <= 100 &&
    Number.isInteger(window.window_duration_mins) &&
    (window.window_duration_mins as number) > 0 &&
    isProviderResetUnixSeconds(window.resets_at)
  );
}

/** How a personal connection authenticates: a provider account, or a user-owned proxy endpoint plus bearer token. */
export const PROVIDER_CONNECTION_KINDS = ["subscription", "custom_proxy"] as const;
export type ProviderConnectionKind = (typeof PROVIDER_CONNECTION_KINDS)[number];

export const CUSTOM_PROXY_BASE_URL_MAX_LENGTH = 2048;
/**
 * Known-secret redaction ignores values shorter than 8 characters
 * (`redact-known-secret-forms.ts`), so a shorter token could leak verbatim
 * through diagnostics; refuse it at connect time.
 */
export const CUSTOM_PROXY_TOKEN_MIN_LENGTH = 8;
/**
 * Must stay strictly below `MAX_SANDBOX_CLI_DIAGNOSTIC_CHARS` (1200), the CLI
 * diagnostic window. Redaction matches the configured token exactly, so a token
 * longer than that window can never be matched: the accumulator physically
 * cannot hold it, and a split one leaves a recoverable fragment behind. Bounding
 * the input is what closes that, rather than retaining unredacted text to
 * compare against. 1024 is far above any real bearer token.
 * `custom-proxy-env.test.ts` fails if either constant moves the wrong way.
 */
export const CUSTOM_PROXY_TOKEN_MAX_LENGTH = 1024;
/** Codex `model_providers.<id>` written for a custom-proxy turn. */
export const CUSTOM_PROXY_PROVIDER_ID = "custom_proxy";
/** Env var that carries the proxy bearer token to each official CLI (Codex reads it through `env_key`). */
export const CUSTOM_PROXY_CODEX_TOKEN_ENV = "OPENAI_API_KEY";
export const CUSTOM_PROXY_CLAUDE_TOKEN_ENV = "ANTHROPIC_AUTH_TOKEN";

export const PROVIDER_SUBSCRIPTION_ACCOUNT_CONNECTION_FIELD_NAMES = {
  connectionKind: "connection_kind",
  proxyBaseUrl: "proxy_base_url",
} as const;

export const PROVIDER_FUNDING_SOURCES = ["personal_subscription", "studio"] as const;
export type ProviderFundingSource = (typeof PROVIDER_FUNDING_SOURCES)[number];

export const PROVIDER_AUTH_SELECTION_REASONS = [
  "legacy_studio",
  "explicit_studio_retry",
  "personal_auth_ineligible",
  "provider_disabled",
  "model_disabled",
  "risk_ack_required",
  "no_eligible_account",
  "auth_expired",
  "provider_limit",
  "account_in_use",
  "decrypt_failed",
  "disconnected_mid_turn",
  "selection_stale",
  "materialize_failed",
] as const;
export type ProviderAuthSelectionReason = (typeof PROVIDER_AUTH_SELECTION_REASONS)[number];

export const PROVIDER_AUTH_PROVENANCE_RESPONSE_FIELD_NAMES = {
  root: "provenance",
  authSource: "auth_source",
  provider: "provider",
  fundingSource: "funding_source",
  accountLabel: "account_label",
  fallbackReason: "fallback_reason",
} as const;

export const PROVIDER_SUBSCRIPTION_ELIGIBILITY_RESPONSE_FIELD_NAMES = {
  connectionEnabled: "connection_enabled",
} as const;

export const PROVIDER_ACCOUNT_MOVE_DIRECTIONS = ["up", "down"] as const;
export type ProviderAccountMoveDirection = (typeof PROVIDER_ACCOUNT_MOVE_DIRECTIONS)[number];

export const ProviderSubscriptionErrorCode = {
  FeatureDisabled: "feature_disabled",
  ProviderDisabled: "provider_disabled",
  RiskAckRequired: "risk_ack_required",
  AuthExpired: "auth_expired",
  ProviderLimit: "provider_limit",
  /** A Claude account whose organization turned off Claude Code for subscription sign-in. */
  OrgAccessDisabled: "org_access_disabled",
  AccountInUse: "account_in_use",
  DecryptFailed: "decrypt_failed",
  DisconnectedMidTurn: "disconnected_mid_turn",
  SelectionStale: "selection_stale",
  MaterializeFailed: "materialize_failed",
  ConnectValidationFailed: "connect_validation_failed",
  DeviceFlowExpired: "device_flow_expired",
  DeviceFlowCancelled: "device_flow_cancelled",
  DeviceFlowUnavailable: "device_flow_unavailable",
  ProxyUrlInvalid: "proxy_url_invalid",
  ProxyValidationFailed: "proxy_validation_failed",
  /** The actor's team allows no selectable model of this provider, so no credential is stored. */
  TeamProviderBlocked: "team_provider_blocked",
} as const;

export type ProviderSubscriptionErrorCode =
  (typeof ProviderSubscriptionErrorCode)[keyof typeof ProviderSubscriptionErrorCode];

// Two failures require a new connection before the next turn: a credential Studio itself cannot
// open, and an account whose organization has turned off Claude Code for subscription sign-in (the
// CLI's own `oauth_org_not_allowed`, a policy no retry changes). A turn whose sign-in the provider
// refused (`auth_expired`) leaves the account ready with that code as a hint: a crash, an outage or
// a connector's own 401 reads the same as a dead login, so the next turn tries again and a success
// clears the hint. A login that is really gone fails every turn with the provider's own error, and
// Agent Settings shows the hint with Reconnect.
export const PROVIDER_SUBSCRIPTION_ATTENTION_ERROR_CODES = [
  ProviderSubscriptionErrorCode.DecryptFailed,
  ProviderSubscriptionErrorCode.OrgAccessDisabled,
] as const satisfies readonly ProviderSubscriptionErrorCode[];

export const PROVIDER_SUBSCRIPTION_ERROR_COPY: Readonly<Record<ProviderSubscriptionErrorCode, string>> = {
  [ProviderSubscriptionErrorCode.FeatureDisabled]: "Personal subscription accounts are not available.",
  [ProviderSubscriptionErrorCode.ProviderDisabled]: "This provider is turned off in Available models.",
  [ProviderSubscriptionErrorCode.RiskAckRequired]: "Review and accept the latest account terms.",
  [ProviderSubscriptionErrorCode.AuthExpired]:
    "The provider refused this account's sign-in on its last turn. If the next turn fails the same way, reconnect it.",
  [ProviderSubscriptionErrorCode.ProviderLimit]:
    "This account recently hit a provider limit, so new turns use your other ready accounts first until they hit a limit too. A successful turn here, or moving it above another account, clears this.",
  [ProviderSubscriptionErrorCode.OrgAccessDisabled]:
    "This Claude account's organization blocks Claude Code. Connect a different Claude account or use Studio credits.",
  [ProviderSubscriptionErrorCode.AccountInUse]: "This account is already in use by another turn.",
  [ProviderSubscriptionErrorCode.DecryptFailed]: "Studio could not open this account securely. Reconnect it.",
  [ProviderSubscriptionErrorCode.DisconnectedMidTurn]: "This account was disconnected while the turn was running.",
  [ProviderSubscriptionErrorCode.SelectionStale]:
    "This account was disconnected or updated. Send the message again or retry with Studio credits.",
  [ProviderSubscriptionErrorCode.MaterializeFailed]: "Studio could not prepare this account for the turn.",
  [ProviderSubscriptionErrorCode.ConnectValidationFailed]:
    "Studio could not validate this account. Check the plan and CLI version.",
  [ProviderSubscriptionErrorCode.DeviceFlowExpired]: "This sign-in code expired. Generate a new code.",
  [ProviderSubscriptionErrorCode.DeviceFlowCancelled]: "This sign-in was cancelled.",
  [ProviderSubscriptionErrorCode.DeviceFlowUnavailable]: "Codex sign-in is temporarily unavailable.",
  [ProviderSubscriptionErrorCode.ProxyUrlInvalid]:
    "Enter the proxy root URL with https. Private-network and localhost addresses are not allowed.",
  [ProviderSubscriptionErrorCode.ProxyValidationFailed]:
    "Studio could not reach this proxy with that token. Check the URL and token, then try again.",
  [ProviderSubscriptionErrorCode.TeamProviderBlocked]:
    "Your team does not allow this provider. Ask your team owner to allow one of its models.",
};

export type ProviderSubscriptionFlags = {
  accountsEnabled: boolean;
  claudeEnabled: boolean;
  codexEnabled: boolean;
};

type FeatureFlagEnv = Readonly<Record<string, string | undefined>>;

/** An explicit "true" or "false" wins; anything else (unset, "1", "TRUE") reads the instance default. */
function explicitFlag(value: string | undefined, fallback: boolean): boolean {
  if (value === "true") return true;
  if (value === "false") return false;
  return fallback;
}

/**
 * Personal plan connect switches. Each reads its env var when set to exactly "true" or
 * "false", else `instanceDefaults.providerSubscriptionsDefault`: off in Awesomic Production,
 * on in the open-source edition so a self-hoster can connect their own plan with no config.
 */
export function providerSubscriptionFlags(
  env: FeatureFlagEnv = process.env,
  defaultEnabled: boolean = instanceDefaults.providerSubscriptionsDefault,
): ProviderSubscriptionFlags {
  return {
    accountsEnabled: explicitFlag(env[PROVIDER_SUBSCRIPTION_ACCOUNTS_ENABLED_ENV], defaultEnabled),
    claudeEnabled: explicitFlag(env[CLAUDE_SUBSCRIPTION_AUTH_ENABLED_ENV], defaultEnabled),
    codexEnabled: explicitFlag(env[CODEX_SUBSCRIPTION_AUTH_ENABLED_ENV], defaultEnabled),
  };
}

/**
 * Operator assertion that this worker is the only process able to execute
 * host-mode personal-auth turns and owns their process-local cleanup lifecycle.
 */
export function providerSubscriptionHostSingleWorkerAttested(env: FeatureFlagEnv = process.env): boolean {
  return env[PROVIDER_SUBSCRIPTION_HOST_SINGLE_WORKER_ATTESTED_ENV] === "true";
}
