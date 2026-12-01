import * as v from "valibot";
import { CREDITS_NAME } from "../lib/credits-name";
import { ApiError, request } from "./client";
import { PROVIDER_AUTH_SOURCE_VALUES } from "./provider-auth-contract";

/** The current disclosure: what Agent Settings shows and every connect or re-acknowledgement sends. */
export const PROVIDER_SUBSCRIPTION_RISK_ACK_VERSION = 2;
/**
 * The oldest acknowledgement that still runs turns (mirrors the worker's
 * `PROVIDER_SUBSCRIPTION_MIN_RISK_ACK_VERSION`): an account between it and the
 * current version stays connected and usable, and is only offered the updated terms.
 * Only a turn on a persistent project runner needs the current version; the
 * worker decides that per turn.
 */
export const PROVIDER_SUBSCRIPTION_MIN_RISK_ACK_VERSION = 1;
export const CODEX_DEVICE_VERIFICATION_ORIGIN = "https://auth.openai.com";
export const PROVIDER_SUBSCRIPTION_ELIGIBILITY_REFRESH_EVENT = "provider-subscription-eligibility-refresh";
export const PROVIDER_SUBSCRIPTION_ELIGIBILITY_MODEL_QUERY = "model";

export const PROVIDER_SUBSCRIPTION_PROVIDERS = ["claude", "codex"] as const;
export const PROVIDER_SUBSCRIPTION_STATUSES = ["ready", "attention", "disabled", "revoked"] as const;
export const PROVIDER_CONNECTION_KINDS = ["subscription", "custom_proxy"] as const;
export const PROVIDER_SUBSCRIPTION_ERROR_CODES = [
  "feature_disabled",
  "provider_disabled",
  "risk_ack_required",
  "auth_expired",
  "provider_limit",
  "org_access_disabled",
  "account_in_use",
  "decrypt_failed",
  "disconnected_mid_turn",
  "selection_stale",
  "materialize_failed",
  "connect_validation_failed",
  "device_flow_expired",
  "device_flow_cancelled",
  "device_flow_unavailable",
  "proxy_url_invalid",
  "proxy_validation_failed",
  "team_provider_blocked",
] as const;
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

/**
 * Error codes and selection reasons no producer writes any more, but which are
 * already durable in `agent_messages.content` and `provider_auth_selections` rows.
 * Retiring a feature removes the writer, never the rows it wrote — see
 * RETIRED_PROVIDER_AUTH_LIFECYCLE_EVENT_VALUES for the incident this prevents.
 *
 * These stay OUT of the live lists on purpose: PROVIDER_SUBSCRIPTION_ERROR_COPY is
 * keyed on the live code union, and a retired code needs no user-facing copy because
 * nothing can produce it. Only readers of persisted rows widen to the PERSISTED_ lists.
 *
 * Add here, never delete. Removing an entry is a data-compatibility break.
 */
export const RETIRED_PROVIDER_SUBSCRIPTION_ERROR_CODES = ["cleanup_failed"] as const;
export const RETIRED_PROVIDER_AUTH_SELECTION_REASONS = ["cleanup_failed"] as const;

/** Every error code that can appear in a persisted transcript row. */
export const PERSISTED_PROVIDER_SUBSCRIPTION_ERROR_CODES = [
  ...PROVIDER_SUBSCRIPTION_ERROR_CODES,
  ...RETIRED_PROVIDER_SUBSCRIPTION_ERROR_CODES,
] as const;

/** Every selection reason that can appear in a persisted provider_auth_selections row. */
export const PERSISTED_PROVIDER_AUTH_SELECTION_REASONS = [
  ...PROVIDER_AUTH_SELECTION_REASONS,
  ...RETIRED_PROVIDER_AUTH_SELECTION_REASONS,
] as const;

export type ProviderSubscriptionProvider = (typeof PROVIDER_SUBSCRIPTION_PROVIDERS)[number];
export type ProviderSubscriptionStatus = (typeof PROVIDER_SUBSCRIPTION_STATUSES)[number];
export type ProviderConnectionKind = (typeof PROVIDER_CONNECTION_KINDS)[number];
export type ProviderSubscriptionErrorCode = (typeof PROVIDER_SUBSCRIPTION_ERROR_CODES)[number];
export type ProviderAuthSelectionReason = (typeof PROVIDER_AUTH_SELECTION_REASONS)[number];
export type PersistedProviderSubscriptionErrorCode = (typeof PERSISTED_PROVIDER_SUBSCRIPTION_ERROR_CODES)[number];
export type PersistedProviderAuthSelectionReason = (typeof PERSISTED_PROVIDER_AUTH_SELECTION_REASONS)[number];
export type ProviderAccountMoveDirection = "up" | "down";

// intentionally duplicated: worker and UI are separate packages; this pins the
// frozen safe-copy contract at the browser boundary without importing backend code.
export const PROVIDER_SUBSCRIPTION_ERROR_COPY: Readonly<Record<ProviderSubscriptionErrorCode, string>> = {
  feature_disabled: "Personal subscription accounts are not available.",
  provider_disabled: "This provider is turned off in Available models.",
  risk_ack_required: "Review and accept the latest account terms.",
  auth_expired:
    "The provider refused this account's sign-in on its last turn. If the next turn fails the same way, reconnect it.",
  provider_limit:
    "This account recently hit a provider limit, so new turns use your other ready accounts first until they hit a limit too. A successful turn here, or moving it above another account, clears this.",
  org_access_disabled: `This Claude account's organization blocks Claude Code. Connect a different Claude account or use ${CREDITS_NAME}.`,
  account_in_use: "This account is already in use by another turn.",
  decrypt_failed: "Awesomic could not open this account securely. Reconnect it.",
  disconnected_mid_turn: "This account was disconnected while the turn was running.",
  selection_stale: `This account was disconnected or updated. Send the message again or retry with ${CREDITS_NAME}.`,
  materialize_failed: "Awesomic could not prepare this account for the turn.",
  connect_validation_failed: "Awesomic could not validate this account. Check the plan and CLI version.",
  device_flow_expired: "This sign-in code expired. Generate a new code.",
  device_flow_cancelled: "This sign-in was cancelled.",
  device_flow_unavailable: "Codex sign-in is temporarily unavailable.",
  proxy_url_invalid: "Enter the proxy root URL with https. Private-network and localhost addresses are not allowed.",
  proxy_validation_failed:
    "Studio could not reach this proxy with that token. Check the URL and token, then try again.",
  team_provider_blocked: "Your team does not allow this provider. Ask your team owner to allow one of its models.",
};

const ProviderSchema = v.picklist(PROVIDER_SUBSCRIPTION_PROVIDERS);
const StatusSchema = v.picklist(PROVIDER_SUBSCRIPTION_STATUSES);
const ErrorCodeSchema = v.picklist(PROVIDER_SUBSCRIPTION_ERROR_CODES);
/**
 * Reads `provider_auth_selections.selection_reason`, which is a durable row, so it
 * takes the persisted union rather than the live producer list. A selection written
 * before a reason was retired must still parse, or `getProviderSubscriptionProvenance`
 * rejects the whole response and the transcript card silently loses its owner attribution.
 */
const SelectionReasonSchema = v.picklist(PERSISTED_PROVIDER_AUTH_SELECTION_REASONS);

export const ProviderSubscriptionAccountSchema = v.object({
  id: v.string(),
  provider: ProviderSchema,
  label: v.string(),
  status: StatusSchema,
  position: v.number(),
  authEpoch: v.string(),
  credentialVersion: v.string(),
  riskAckVersion: v.number(),
  lastErrorCode: v.nullable(ErrorCodeSchema),
  createdAt: v.string(),
  updatedAt: v.string(),
  lastUsedAt: v.nullable(v.string()),
  revokedAt: v.nullable(v.string()),
  connectionKind: v.picklist(PROVIDER_CONNECTION_KINDS),
  proxyBaseUrl: v.nullable(v.string()),
});

export type ProviderSubscriptionAccount = v.InferOutput<typeof ProviderSubscriptionAccountSchema>;

const NonnegativeNumberSchema = v.pipe(v.number(), v.minValue(0));
export const ProviderSubscriptionUsageMetricsSchema = v.object({
  turns: NonnegativeNumberSchema,
  inputTokens: NonnegativeNumberSchema,
  outputTokens: NonnegativeNumberSchema,
  models: v.array(v.string()),
  lastUsedAt: v.nullable(v.string()),
  studioCreditsSavedUsd: NonnegativeNumberSchema,
});
export const ProviderSubscriptionAccountUsageSchema = v.object({
  accountId: v.string(),
  windows: v.object({
    "24h": ProviderSubscriptionUsageMetricsSchema,
    "7d": ProviderSubscriptionUsageMetricsSchema,
    "30d": ProviderSubscriptionUsageMetricsSchema,
  }),
});
export const ProviderSubscriptionUsageResponseSchema = v.object({
  asOf: v.string(),
  accounts: v.array(ProviderSubscriptionAccountUsageSchema),
});
export type ProviderSubscriptionUsageMetrics = v.InferOutput<typeof ProviderSubscriptionUsageMetricsSchema>;
export type ProviderSubscriptionAccountUsage = v.InferOutput<typeof ProviderSubscriptionAccountUsageSchema>;
export type ProviderSubscriptionUsageResponse = v.InferOutput<typeof ProviderSubscriptionUsageResponseSchema>;

const ProviderRateLimitWindowSchema = v.strictObject({
  usedPercent: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(100)),
  windowDurationMins: v.pipe(v.number(), v.integer(), v.minValue(1)),
  resetsAt: v.pipe(v.number(), v.integer(), v.minValue(946_684_800), v.maxValue(4_102_444_800)),
});
/**
 * Mirrors the worker's PROVIDER_REMAINING_USAGE_AVAILABILITIES. `not_observed`:
 * a Claude subscription whose usage no turn has reported yet.
 */
export const PROVIDER_REMAINING_USAGE_AVAILABILITIES = ["available", "not_observed", "unavailable"] as const;
export const ProviderRemainingUsageResponseSchema = v.strictObject({
  accountId: v.string(),
  provider: ProviderSchema,
  availability: v.picklist(PROVIDER_REMAINING_USAGE_AVAILABILITIES),
  primary: v.nullable(ProviderRateLimitWindowSchema),
  secondary: v.nullable(ProviderRateLimitWindowSchema),
  /** When a turn last reported this usage (Claude); null when it was read live (Codex). */
  observedAt: v.nullable(
    v.pipe(
      v.string(),
      v.check((value) => !Number.isNaN(Date.parse(value)), "Invalid usage report time"),
    ),
  ),
});
export type ProviderRateLimitWindow = v.InferOutput<typeof ProviderRateLimitWindowSchema>;
export type ProviderRemainingUsageResponse = v.InferOutput<typeof ProviderRemainingUsageResponseSchema>;

const AccountsResponseSchema = v.object({
  accounts: v.array(ProviderSubscriptionAccountSchema),
});
const AccountResponseSchema = v.object({
  account: ProviderSubscriptionAccountSchema,
});
const TrustedVerificationUrlSchema = v.pipe(
  v.string(),
  v.url(),
  v.check((value) => new URL(value).origin === CODEX_DEVICE_VERIFICATION_ORIGIN, "Untrusted verification URL"),
);
/** Mirrors the worker's PROVIDER_DEVICE_FLOW_ERROR_CODES: why a device flow ended in `error`. */
export const PROVIDER_DEVICE_FLOW_ERROR_CODES = ["device_flow_unavailable", "team_provider_blocked"] as const;
export const ProviderDeviceFlowSchema = v.object({
  flowId: v.string(),
  provider: v.literal("codex"),
  status: v.picklist(["pending", "completed", "cancelled", "expired", "error"]),
  verificationUrl: TrustedVerificationUrlSchema,
  userCode: v.pipe(v.string(), v.regex(/^[A-Z0-9-]*$/i)),
  expiresAt: v.number(),
  pollIntervalMs: v.number(),
  errorCode: v.nullable(v.picklist(PROVIDER_DEVICE_FLOW_ERROR_CODES)),
});
export type ProviderDeviceFlow = v.InferOutput<typeof ProviderDeviceFlowSchema>;

const DeviceFlowStartResponseSchema = v.object({
  flow: ProviderDeviceFlowSchema,
  resumed: v.boolean(),
});
const DeviceFlowResponseSchema = v.object({ flow: ProviderDeviceFlowSchema });

export const ProviderEligibilitySchema = v.object({
  eligible: v.boolean(),
  reason: v.nullable(ErrorCodeSchema),
  accountId: v.nullable(v.string()),
  connectionEnabled: v.boolean(),
});
const EligibilityResponseSchema = v.object({
  providers: v.object({
    claude: ProviderEligibilitySchema,
    codex: ProviderEligibilitySchema,
  }),
});
export type ProviderEligibility = v.InferOutput<typeof ProviderEligibilitySchema>;
export type ProviderSubscriptionEligibility = v.InferOutput<typeof EligibilityResponseSchema>["providers"];

const ProviderSubscriptionProvenanceSchema = v.object({
  authSource: v.picklist(PROVIDER_AUTH_SOURCE_VALUES),
  provider: ProviderSchema,
  fundingSource: v.picklist(["personal_subscription", "studio"]),
  accountLabel: v.nullable(v.string()),
  fallbackReason: v.nullable(SelectionReasonSchema),
});
const ProviderSubscriptionProvenanceResponseSchema = v.object({
  provenance: ProviderSubscriptionProvenanceSchema,
});
export type ProviderSubscriptionProvenance = v.InferOutput<typeof ProviderSubscriptionProvenanceSchema>;

export interface ClaudeSubscriptionInput {
  label?: string;
  setupToken: string;
  riskAckVersion: number;
}

export interface CustomProxyInput {
  provider: ProviderSubscriptionProvider;
  label?: string;
  baseUrl: string;
  token: string;
  riskAckVersion: number;
}

export interface CodexDeviceFlowInput {
  label?: string;
  riskAckVersion: number;
  accountId?: string;
}

export function providerSubscriptionErrorCode(value: unknown): ProviderSubscriptionErrorCode | null {
  const body = value instanceof ApiError ? value.body : value;
  if (!body || typeof body !== "object" || !("code" in body)) return null;
  const parsed = v.safeParse(ErrorCodeSchema, (body as { code: unknown }).code);
  return parsed.success ? parsed.output : null;
}

export async function listProviderSubscriptionAccounts(): Promise<ProviderSubscriptionAccount[]> {
  const response = await request<v.InferOutput<typeof AccountsResponseSchema>>("/provider-subscription-accounts", {
    schema: AccountsResponseSchema,
  });
  return response.accounts;
}

export async function getProviderSubscriptionUsage(): Promise<ProviderSubscriptionUsageResponse> {
  return request<ProviderSubscriptionUsageResponse>("/provider-subscription-accounts/usage", {
    schema: ProviderSubscriptionUsageResponseSchema,
  });
}

export async function getProviderRemainingUsage(accountId: string): Promise<ProviderRemainingUsageResponse> {
  return request<v.InferOutput<typeof ProviderRemainingUsageResponseSchema>>(
    `/provider-subscription-accounts/${accountId}/remaining-usage`,
    { schema: ProviderRemainingUsageResponseSchema },
  );
}

export async function connectClaudeSubscription(input: ClaudeSubscriptionInput): Promise<ProviderSubscriptionAccount> {
  const response = await request<v.InferOutput<typeof AccountResponseSchema>>("/provider-subscription-accounts", {
    method: "POST",
    body: { provider: "claude", ...input },
    schema: AccountResponseSchema,
  });
  return response.account;
}

export async function connectCustomProxy(input: CustomProxyInput): Promise<ProviderSubscriptionAccount> {
  const response = await request<v.InferOutput<typeof AccountResponseSchema>>("/provider-subscription-custom-proxies", {
    method: "POST",
    body: { ...input },
    schema: AccountResponseSchema,
  });
  return response.account;
}

export async function updateProviderSubscriptionAccount(
  accountId: string,
  patch: { label?: string; status?: "ready" | "disabled" },
): Promise<ProviderSubscriptionAccount> {
  const response = await request<v.InferOutput<typeof AccountResponseSchema>>(
    `/provider-subscription-accounts/${accountId}`,
    { method: "PATCH", body: patch, schema: AccountResponseSchema },
  );
  return response.account;
}

export async function moveProviderSubscriptionAccount(
  accountId: string,
  direction: ProviderAccountMoveDirection,
): Promise<ProviderSubscriptionAccount[]> {
  const response = await request<v.InferOutput<typeof AccountsResponseSchema>>(
    `/provider-subscription-accounts/${accountId}/move`,
    { method: "POST", body: { direction }, schema: AccountsResponseSchema },
  );
  return response.accounts;
}

export async function acknowledgeProviderSubscriptionRisk(accountId: string): Promise<ProviderSubscriptionAccount> {
  const response = await request<v.InferOutput<typeof AccountResponseSchema>>(
    `/provider-subscription-accounts/${accountId}/acknowledge-risk`,
    {
      method: "POST",
      body: { riskAckVersion: PROVIDER_SUBSCRIPTION_RISK_ACK_VERSION },
      schema: AccountResponseSchema,
    },
  );
  return response.account;
}

export async function reconnectClaudeSubscription(
  accountId: string,
  input: Omit<ClaudeSubscriptionInput, "label"> & { label?: string },
): Promise<ProviderSubscriptionAccount> {
  const response = await request<v.InferOutput<typeof AccountResponseSchema>>(
    `/provider-subscription-accounts/${accountId}/reconnect`,
    { method: "POST", body: input, schema: AccountResponseSchema },
  );
  return response.account;
}

export async function disconnectProviderSubscription(accountId: string): Promise<ProviderSubscriptionAccount> {
  const response = await request<v.InferOutput<typeof AccountResponseSchema>>(
    `/provider-subscription-accounts/${accountId}`,
    { method: "DELETE", schema: AccountResponseSchema },
  );
  return response.account;
}

export async function startCodexDeviceFlow(
  input: CodexDeviceFlowInput,
): Promise<{ flow: ProviderDeviceFlow; resumed: boolean }> {
  return request<v.InferOutput<typeof DeviceFlowStartResponseSchema>>("/provider-subscription-device-flows", {
    method: "POST",
    body: { provider: "codex", ...input },
    schema: DeviceFlowStartResponseSchema,
  });
}

export async function getCodexDeviceFlow(flowId: string): Promise<ProviderDeviceFlow> {
  const response = await request<v.InferOutput<typeof DeviceFlowResponseSchema>>(
    `/provider-subscription-device-flows/${flowId}`,
    { schema: DeviceFlowResponseSchema, retry: false },
  );
  return response.flow;
}

export async function cancelCodexDeviceFlow(flowId: string): Promise<ProviderDeviceFlow> {
  const response = await request<v.InferOutput<typeof DeviceFlowResponseSchema>>(
    `/provider-subscription-device-flows/${flowId}`,
    { method: "DELETE", schema: DeviceFlowResponseSchema },
  );
  return response.flow;
}

export async function getProviderSubscriptionEligibility(model?: string): Promise<ProviderSubscriptionEligibility> {
  const modelQuery = model ? `?${PROVIDER_SUBSCRIPTION_ELIGIBILITY_MODEL_QUERY}=${encodeURIComponent(model)}` : "";
  const response = await request<v.InferOutput<typeof EligibilityResponseSchema>>(
    `/provider-subscription-eligibility${modelQuery}`,
    { schema: EligibilityResponseSchema },
  );
  return response.providers;
}

export async function getProviderSubscriptionProvenance(
  sessionId: string,
  messageId: string,
): Promise<ProviderSubscriptionProvenance | null> {
  try {
    const response = await request<v.InferOutput<typeof ProviderSubscriptionProvenanceResponseSchema>>(
      `/provider-subscription-provenance/${sessionId}/${messageId}`,
      { schema: ProviderSubscriptionProvenanceResponseSchema, retry: false },
    );
    return response.provenance;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}
