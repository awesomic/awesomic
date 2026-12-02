import { randomUUID } from "node:crypto";
import { isProviderAllowedForTeam, type TeamModelAllowlist } from "@/agent/model-capabilities/team-model-allowlist.ts";
import { isManagedCodexRoute, type ManagedCodexRouteSnapshot } from "@/agent/provider-auth/managed-codex-route.ts";
import {
  recordProviderAuthActiveRevoke,
  recordProviderAuthDisconnect,
  recordProviderAuthReconnect,
} from "@/agent/provider-auth/metrics.ts";
import type { AgentModelToggles } from "@/agent/provider-auth/model-toggles.ts";
import {
  isAgentModelEnabledForUser,
  isAgentProviderEnabledForUser,
  providerForAgentModel,
} from "@/agent/provider-auth/model-toggles.ts";
import { pickProviderAuthAccount } from "@/agent/provider-auth/selection.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { jsonResponse, readSensitiveJsonBody } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import type { CustomProxyProbeResult } from "@/integrations/custom-proxy-probe.ts";
import { normalizeCustomProxyBaseUrl } from "@/integrations/custom-proxy-url.ts";
import type { ProviderDeviceFlowState, ProviderDeviceFlowStore } from "@/integrations/provider-device-flow.ts";
import type { ProviderRemainingUsageResponse } from "@/integrations/provider-remaining-usage.ts";
import {
  isPublishedProviderRiskAckVersion,
  PROVIDER_AUTH_PROVENANCE_RESPONSE_FIELD_NAMES,
  PROVIDER_SUBSCRIPTION_ELIGIBILITY_RESPONSE_FIELD_NAMES,
  PROVIDER_SUBSCRIPTION_ERROR_COPY,
  PROVIDER_SUBSCRIPTION_MIN_RISK_ACK_VERSION,
  type ProviderAccountMoveDirection,
  type ProviderAuthSelectionReason,
  type ProviderAuthSource,
  type ProviderFundingSource,
  ProviderSubscriptionErrorCode,
  type ProviderSubscriptionFlags,
  type ProviderSubscriptionProvider,
} from "@/integrations/provider-subscription-contract.ts";
import {
  PROVIDER_SUBSCRIPTION_ENVELOPE_VERSION,
  type ProviderSubscriptionCredentialBinding,
  ProviderSubscriptionCredentialValidationError,
  parseCustomProxyToken,
} from "@/integrations/provider-subscription-crypto.ts";
import type { ProviderSubscriptionStore } from "@/integrations/provider-subscription-store.ts";
import {
  deriveProviderSubscriptionIdempotentUuid,
  maskProviderAccount,
} from "@/integrations/provider-subscription-store.ts";
import {
  loadProviderSubscriptionUsage,
  type ProviderSubscriptionUsageResponse,
} from "@/monitoring/provider-subscription-usage.ts";
import { ForbiddenError, NotFoundError, ValidationError } from "@/shared/index.ts";

const ACCOUNT_LABEL_MAX_LENGTH = 80;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IDEMPOTENCY_KEY_MAX_LENGTH = 200;

export interface CodexDeviceFlowStart {
  flowId: string;
  verificationUrl: string;
  userCode: string;
  expiresInSeconds: number;
}

interface ProviderSubscriptionRouteDeps {
  pool?: PgPool;
  store: ProviderSubscriptionStore;
  deviceFlows: ProviderDeviceFlowStore;
  flags: () => ProviderSubscriptionFlags;
  encryptCredentials: (binding: ProviderSubscriptionCredentialBinding, credentials: unknown) => string;
  validateClaudeCredentials: (credentials: unknown) => Promise<boolean>;
  probeCustomProxy?: (input: { baseUrl: string; hostname: string; token: string }) => Promise<CustomProxyProbeResult>;
  /** Whether an app admin turned custom proxies on for one of the user's teams. */
  isCustomProxyEnabled: (userId: string) => Promise<boolean>;
  loadAgentModelToggles: (userId: string) => Promise<AgentModelToggles>;
  /**
   * The admin-set Codex route for the user in a team (`loadUserCodexRoute`). A
   * route other than the standard one runs every Codex turn without a personal
   * account, so eligibility must not name one.
   */
  loadCodexRoute: (userId: string, teamId: string | null) => Promise<ManagedCodexRouteSnapshot["route"] | null>;
  /**
   * The actor's home-team model allowlist; a provider it allows no model of cannot
   * store a credential. Personal accounts follow the person's home team; turns are
   * still checked against the project's team at admission.
   */
  loadTeamModelAllowlist: (userId: string) => Promise<TeamModelAllowlist>;
  startCodexDeviceFlow?: (input: {
    flowId: string;
    userId: string;
    label: string | null;
    riskAckVersion: number;
    reconnectAccountId: string | null;
  }) => Promise<CodexDeviceFlowStart>;
  cancelCodexDeviceFlow?: (flowId: string) => Promise<void>;
  isCodexDeviceFlowActive?: (flowId: string) => boolean;
  interruptProviderAccount?: (accountId: string) => Promise<number>;
  loadUsage?: (ownerUserId: string) => Promise<ProviderSubscriptionUsageResponse>;
  loadRemainingUsage?: (ownerUserId: string, accountId: string) => Promise<ProviderRemainingUsageResponse>;
  invalidateRemainingUsage?: (ownerUserId: string, accountId: string, authEpoch: string) => Promise<void>;
  matchesCodexDeviceFlowIntent?: (
    flowId: string,
    intent: { label: string | null; riskAckVersion: number; reconnectAccountId: string | null },
  ) => boolean;
}

interface ProviderAuthProvenanceRow {
  auth_source: ProviderAuthSource;
  provider: ProviderSubscriptionProvider;
  funding_source: ProviderFundingSource;
  account_label_snapshot: string | null;
  selection_reason: ProviderAuthSelectionReason | null;
}

function errorResponse(code: keyof typeof PROVIDER_SUBSCRIPTION_ERROR_COPY, status: number): Response {
  return jsonResponse({ code, message: PROVIDER_SUBSCRIPTION_ERROR_COPY[code] }, status);
}

function requireAccountsEnabled(flags: ProviderSubscriptionFlags): Response | null {
  return flags.accountsEnabled ? null : errorResponse(ProviderSubscriptionErrorCode.FeatureDisabled, 404);
}

function requireProviderEnabled(
  flags: ProviderSubscriptionFlags,
  provider: ProviderSubscriptionProvider,
): Response | null {
  const enabled = provider === "claude" ? flags.claudeEnabled : flags.codexEnabled;
  return enabled ? null : errorResponse(ProviderSubscriptionErrorCode.ProviderDisabled, 404);
}

function parseLabel(value: unknown, fallback: string): string {
  if (value === undefined) return fallback;
  if (typeof value !== "string") throw new ValidationError("label must be a string");
  const label = value.trim();
  if (label.length < 1 || label.length > ACCOUNT_LABEL_MAX_LENGTH) {
    throw new ValidationError(`label must be between 1 and ${ACCOUNT_LABEL_MAX_LENGTH} characters`);
  }
  return label;
}

/**
 * The disclosure version this request acknowledged, recorded as exactly that.
 * Any published version is accepted: a tab still on the v1 bundle sends 1, which
 * keeps every turn that needs no more than v1 running
 * (`requiredProviderRiskAckVersion`). It is never recorded as the current
 * version and never refused for being stale.
 */
function parseRiskAcknowledgement(value: unknown): number | Response {
  return isPublishedProviderRiskAckVersion(value)
    ? value
    : errorResponse(ProviderSubscriptionErrorCode.RiskAckRequired, 409);
}

/** A reconnect keeps the owner's acknowledgement when it sends none, and never lowers it. */
function parseReconnectRiskAcknowledgement(existingVersion: number, value: unknown): number | Response {
  if (value === undefined && isPublishedProviderRiskAckVersion(existingVersion)) return existingVersion;
  const acknowledged = parseRiskAcknowledgement(value);
  return typeof acknowledged === "number" ? Math.max(existingVersion, acknowledged) : acknowledged;
}

function parseProvider(value: unknown): ProviderSubscriptionProvider {
  if (value !== "claude" && value !== "codex") throw new ValidationError("Unsupported provider");
  return value;
}

function assertUuid(value: string, resource: string): void {
  if (!UUID_PATTERN.test(value)) throw new NotFoundError(resource, value);
}

function requireIdempotencyKey(req: Request): string {
  const value = req.headers.get("Idempotency-Key")?.trim() ?? "";
  if (value.length < 1 || value.length > IDEMPOTENCY_KEY_MAX_LENGTH || !/^[\x21-\x7E]+$/.test(value)) {
    throw new ValidationError(`Idempotency-Key must be between 1 and ${IDEMPOTENCY_KEY_MAX_LENGTH} characters`);
  }
  return value;
}

const CUSTOM_PROXY_RECONNECT_MESSAGE = "Custom proxy connections reconnect by connecting again";

function assertNotCustomProxy(account: { connection_kind: string }): void {
  if (account.connection_kind === "custom_proxy") throw new ValidationError(CUSTOM_PROXY_RECONNECT_MESSAGE);
}

function assertExactFields(body: Record<string, unknown>, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed);
  const unknown = Object.keys(body).find((key) => !allowedSet.has(key));
  if (unknown) throw new ValidationError(`Unknown request field: ${unknown}`);
}

function serializeFlow(state: ProviderDeviceFlowState) {
  return {
    flow_id: state.flow_id,
    provider: state.provider,
    status: state.status,
    verification_url: state.verification_url,
    user_code: state.user_code,
    expires_at: state.expires_at,
    poll_interval_ms: state.poll_interval_ms,
    error_code: state.error_code,
  };
}

export function createProviderSubscriptionAccountHandlers(deps: ProviderSubscriptionRouteDeps) {
  // Every path that stores a credential passes here: a member whose team allows
  // no model of this provider could only hand over a login no turn can use.
  async function requireProviderAllowedByTeam(
    userId: string,
    provider: ProviderSubscriptionProvider,
  ): Promise<Response | null> {
    return isProviderAllowedForTeam(await deps.loadTeamModelAllowlist(userId), provider)
      ? null
      : errorResponse(ProviderSubscriptionErrorCode.TeamProviderBlocked, 403);
  }

  async function list(_req: Request, ctx: AuthContext): Promise<Response> {
    const flags = deps.flags();
    const disabled = requireAccountsEnabled(flags);
    if (disabled) return disabled;
    return jsonResponse({ accounts: await deps.store.listAccounts(ctx.userId) });
  }

  async function usage(_req: Request, ctx: AuthContext): Promise<Response> {
    const disabled = requireAccountsEnabled(deps.flags());
    if (disabled) return disabled;
    if (deps.loadUsage) return jsonResponse(await deps.loadUsage(ctx.userId));
    if (!deps.pool) throw new Error("Provider subscription usage pool is unavailable");
    const response = await loadProviderSubscriptionUsage(deps.pool, ctx.userId);
    return jsonResponse(response);
  }

  async function remainingUsage(_req: Request, ctx: AuthContext, accountId: string): Promise<Response> {
    const disabled = requireAccountsEnabled(deps.flags());
    if (disabled) return disabled;
    assertUuid(accountId, "provider account");
    if (!deps.loadRemainingUsage) throw new Error("Provider remaining usage is unavailable");
    return jsonResponse(await deps.loadRemainingUsage(ctx.userId, accountId));
  }

  async function create(req: Request, ctx: AuthContext): Promise<Response> {
    const flags = deps.flags();
    const disabled = requireAccountsEnabled(flags);
    if (disabled) return disabled;
    const body = await readSensitiveJsonBody<Record<string, unknown>>(req);
    assertExactFields(body, ["provider", "label", "setup_token", "risk_ack_version"]);
    const provider = parseProvider(body.provider);
    const providerDisabled = requireProviderEnabled(flags, provider);
    if (providerDisabled) return providerDisabled;
    if (provider !== "claude") {
      throw new ValidationError("Codex accounts connect through the device flow");
    }
    const teamBlocked = await requireProviderAllowedByTeam(ctx.userId, provider);
    if (teamBlocked) return teamBlocked;
    const riskAckVersion = parseRiskAcknowledgement(body.risk_ack_version);
    if (typeof riskAckVersion !== "number") return riskAckVersion;
    const label = body.label === undefined ? null : parseLabel(body.label, "");
    const idempotencyKey = requireIdempotencyKey(req);
    const accountId = deriveProviderSubscriptionIdempotentUuid(["connect", ctx.userId, provider, idempotencyKey]);
    const authEpoch = deriveProviderSubscriptionIdempotentUuid(["connect-epoch", accountId, idempotencyKey]);
    const replay = await deps.store.getOwnedAccount(ctx.userId, accountId);
    if (replay?.id === accountId && replay.provider === provider) {
      return jsonResponse({ account: maskProviderAccount(replay) });
    }
    if (!(await deps.validateClaudeCredentials({ setup_token: body.setup_token }).catch(() => false))) {
      return errorResponse(ProviderSubscriptionErrorCode.ConnectValidationFailed, 400);
    }
    // Re-read after the slow check: the team may have blocked the provider while
    // it ran, and nothing must be stored after that (as Codex completion does).
    const blockedDuringValidation = await requireProviderAllowedByTeam(ctx.userId, provider);
    if (blockedDuringValidation) return blockedDuringValidation;
    const binding: ProviderSubscriptionCredentialBinding = {
      userId: ctx.userId,
      accountId,
      provider,
      authEpoch,
      envelopeVersion: PROVIDER_SUBSCRIPTION_ENVELOPE_VERSION,
    };
    let encryptedCredentials: string;
    try {
      encryptedCredentials = deps.encryptCredentials(binding, { setup_token: body.setup_token });
    } catch {
      return errorResponse(ProviderSubscriptionErrorCode.ConnectValidationFailed, 400);
    }
    const account = await deps.store.createAccount({
      accountId,
      authEpoch,
      userId: ctx.userId,
      provider,
      label,
      encryptedCredentials,
      riskAckVersion,
    });
    return jsonResponse({ account });
  }

  async function createCustomProxy(req: Request, ctx: AuthContext): Promise<Response> {
    const flags = deps.flags();
    const disabled = requireAccountsEnabled(flags);
    if (disabled) return disabled;
    const body = await readSensitiveJsonBody<Record<string, unknown>>(req);
    assertExactFields(body, ["provider", "label", "base_url", "token", "risk_ack_version"]);
    const provider = parseProvider(body.provider);
    const providerDisabled = requireProviderEnabled(flags, provider);
    if (providerDisabled) return providerDisabled;
    if (!(await deps.isCustomProxyEnabled(ctx.userId))) {
      throw new ForbiddenError("Custom proxy is not enabled for your team");
    }
    const teamBlocked = await requireProviderAllowedByTeam(ctx.userId, provider);
    if (teamBlocked) return teamBlocked;
    const riskAckVersion = parseRiskAcknowledgement(body.risk_ack_version);
    if (typeof riskAckVersion !== "number") return riskAckVersion;
    const label = body.label === undefined ? null : parseLabel(body.label, "");
    const idempotencyKey = requireIdempotencyKey(req);
    const accountId = deriveProviderSubscriptionIdempotentUuid(["connect-proxy", ctx.userId, provider, idempotencyKey]);
    const authEpoch = deriveProviderSubscriptionIdempotentUuid(["connect-proxy-epoch", accountId, idempotencyKey]);
    const replay = await deps.store.getOwnedAccount(ctx.userId, accountId);
    if (replay?.id === accountId && replay.provider === provider) {
      return jsonResponse({ account: maskProviderAccount(replay) });
    }
    if (typeof body.base_url !== "string") throw new ValidationError("base_url must be a string");
    const normalized = normalizeCustomProxyBaseUrl(body.base_url);
    if (!normalized.ok) return errorResponse(ProviderSubscriptionErrorCode.ProxyUrlInvalid, 400);
    let bundle: ReturnType<typeof parseCustomProxyToken>;
    try {
      bundle = parseCustomProxyToken(provider, { token: body.token });
    } catch (error) {
      if (error instanceof ProviderSubscriptionCredentialValidationError) {
        throw new ValidationError("token must be a printable bearer token");
      }
      throw error;
    }
    // Every accepted URL is probed: the CLI runs on the worker, not the user's
    // computer, so the proxy must be reachable from here (D3).
    if (!deps.probeCustomProxy) throw new Error("Custom proxy probe is unavailable");
    const probe = await deps.probeCustomProxy({
      baseUrl: normalized.baseUrl,
      hostname: normalized.hostname,
      token: bundle.token,
    });
    if (probe !== "ok") return errorResponse(ProviderSubscriptionErrorCode.ProxyValidationFailed, 400);
    // Re-read after the slow check: the team may have blocked the provider while
    // it ran, and nothing must be stored after that (as Codex completion does).
    const blockedDuringProbe = await requireProviderAllowedByTeam(ctx.userId, provider);
    if (blockedDuringProbe) return blockedDuringProbe;
    const binding: ProviderSubscriptionCredentialBinding = {
      userId: ctx.userId,
      accountId,
      provider,
      authEpoch,
      envelopeVersion: PROVIDER_SUBSCRIPTION_ENVELOPE_VERSION,
    };
    let encryptedCredentials: string;
    try {
      encryptedCredentials = deps.encryptCredentials(binding, bundle);
    } catch {
      return errorResponse(ProviderSubscriptionErrorCode.ProxyValidationFailed, 400);
    }
    const account = await deps.store.createAccount({
      accountId,
      authEpoch,
      userId: ctx.userId,
      provider,
      label,
      encryptedCredentials,
      riskAckVersion,
      connectionKind: "custom_proxy",
      proxyBaseUrl: normalized.baseUrl,
    });
    return jsonResponse({ account });
  }

  async function patch(req: Request, ctx: AuthContext, accountId: string): Promise<Response> {
    const disabled = requireAccountsEnabled(deps.flags());
    if (disabled) return disabled;
    assertUuid(accountId, "provider account");
    const body = await readSensitiveJsonBody<Record<string, unknown>>(req);
    assertExactFields(body, ["label", "status"]);
    const label = body.label === undefined ? undefined : parseLabel(body.label, "");
    let status: "ready" | "disabled" | undefined;
    if (body.status !== undefined) {
      if (body.status !== "ready" && body.status !== "disabled") {
        throw new ValidationError("status must be ready or disabled");
      }
      status = body.status;
    }
    if (label === undefined && status === undefined) throw new ValidationError("No supported fields to update");
    if (status !== undefined) {
      const existing = await deps.store.getOwnedAccount(ctx.userId, accountId);
      if (!existing || existing.status === "revoked") throw new NotFoundError("provider account", accountId);
      if (existing.status !== "ready" && existing.status !== "disabled") {
        throw new ValidationError("Reconnect this account before enabling or disabling it");
      }
    }
    const account = await deps.store.updateAccount(ctx.userId, accountId, { label, status });
    if (!account) throw new NotFoundError("provider account", accountId);
    return jsonResponse({ account });
  }

  async function disconnect(_req: Request, ctx: AuthContext, accountId: string): Promise<Response> {
    const disabled = requireAccountsEnabled(deps.flags());
    if (disabled) return disabled;
    assertUuid(accountId, "provider account");
    const existing = await deps.store.getOwnedAccount(ctx.userId, accountId);
    if (!existing) throw new NotFoundError("provider account", accountId);
    const account = await deps.store.revokeAccount(ctx.userId, accountId);
    if (!account) throw new NotFoundError("provider account", accountId);
    await deps.invalidateRemainingUsage?.(ctx.userId, accountId, existing.auth_epoch);
    // Revocation rotates the epoch and deletes ciphertext first, atomically
    // blocking any queued/new materialization before active turns are aborted.
    recordProviderAuthDisconnect(existing.provider);
    void deps
      .interruptProviderAccount?.(accountId)
      .then((count) => recordProviderAuthActiveRevoke(existing.provider, count))
      .catch(() => undefined);
    return jsonResponse({ account });
  }

  async function move(req: Request, ctx: AuthContext, accountId: string): Promise<Response> {
    const disabled = requireAccountsEnabled(deps.flags());
    if (disabled) return disabled;
    assertUuid(accountId, "provider account");
    const body = await readSensitiveJsonBody<Record<string, unknown>>(req);
    assertExactFields(body, ["direction"]);
    if (body.direction !== "up" && body.direction !== "down") {
      throw new ValidationError("direction must be up or down");
    }
    const accounts = await deps.store.moveAccount(
      ctx.userId,
      accountId,
      body.direction as ProviderAccountMoveDirection,
    );
    if (!accounts) throw new NotFoundError("provider account", accountId);
    return jsonResponse({ accounts });
  }

  async function acknowledgeRisk(req: Request, ctx: AuthContext, accountId: string): Promise<Response> {
    const disabled = requireAccountsEnabled(deps.flags());
    if (disabled) return disabled;
    assertUuid(accountId, "provider account");
    const body = await readSensitiveJsonBody<Record<string, unknown>>(req);
    assertExactFields(body, ["risk_ack_version"]);
    const riskAckVersion = parseRiskAcknowledgement(body.risk_ack_version);
    if (typeof riskAckVersion !== "number") return riskAckVersion;
    const account = await deps.store.acknowledgeRisk(ctx.userId, accountId, riskAckVersion);
    if (!account) throw new NotFoundError("provider account", accountId);
    return jsonResponse({ account });
  }

  async function beginCodexDeviceFlow(
    ctx: AuthContext,
    input: { label: string | null; riskAckVersion: number; reconnectAccountId: string | null },
  ): Promise<Response> {
    async function resumeOrRetire(active: ProviderDeviceFlowState | null): Promise<Response | null> {
      if (active?.status !== "pending") return null;
      const localProcessState = deps.isCodexDeviceFlowActive?.(active.flow_id);
      if (localProcessState === false) {
        // This worker cannot distinguish a dead local process from a live flow
        // owned by another worker. Only the authoritative owner or Redis TTL
        // may retire the distributed lease.
        return errorResponse(ProviderSubscriptionErrorCode.DeviceFlowUnavailable, 409);
      }
      if (deps.matchesCodexDeviceFlowIntent?.(active.flow_id, input) === true) {
        return jsonResponse({ flow: serializeFlow(active), resumed: true });
      }
      if (!deps.cancelCodexDeviceFlow) {
        return errorResponse(ProviderSubscriptionErrorCode.DeviceFlowUnavailable, 409);
      }
      try {
        await deps.cancelCodexDeviceFlow(active.flow_id);
      } catch {
        return errorResponse(ProviderSubscriptionErrorCode.DeviceFlowUnavailable, 409);
      }
      await deps.deviceFlows.cancel(ctx.userId, active.flow_id);
      return null;
    }

    const active = await deps.deviceFlows.getActive(ctx.userId, "codex");
    const activeResponse = await resumeOrRetire(active);
    if (activeResponse) return activeResponse;
    if (!deps.startCodexDeviceFlow) {
      return errorResponse(ProviderSubscriptionErrorCode.DeviceFlowUnavailable, 503);
    }
    const flowId = randomUUID();
    if (!(await deps.deviceFlows.claimStarting(ctx.userId, "codex", flowId))) {
      const resumed = await deps.deviceFlows.getActive(ctx.userId, "codex");
      const resumedResponse = await resumeOrRetire(resumed);
      if (resumedResponse) return resumedResponse;
      if (!(await deps.deviceFlows.claimStarting(ctx.userId, "codex", flowId))) {
        return errorResponse(ProviderSubscriptionErrorCode.DeviceFlowUnavailable, 409);
      }
    }
    try {
      const started = await deps.startCodexDeviceFlow({
        flowId,
        userId: ctx.userId,
        label: input.label,
        riskAckVersion: input.riskAckVersion,
        reconnectAccountId: input.reconnectAccountId,
      });
      const state = await deps.deviceFlows.start({
        userId: ctx.userId,
        flowId: started.flowId,
        provider: "codex",
        verificationUrl: started.verificationUrl,
        userCode: started.userCode,
        expiresInSeconds: started.expiresInSeconds,
      });
      return jsonResponse({ flow: serializeFlow(state), resumed: false });
    } catch {
      try {
        await deps.cancelCodexDeviceFlow?.(flowId);
      } catch {
        return errorResponse(ProviderSubscriptionErrorCode.DeviceFlowUnavailable, 409);
      }
      await deps.deviceFlows.fail(ctx.userId, flowId);
      await deps.deviceFlows.releaseClaim(ctx.userId, "codex", flowId);
      return errorResponse(ProviderSubscriptionErrorCode.DeviceFlowUnavailable, 503);
    }
  }

  async function reconnect(req: Request, ctx: AuthContext, accountId: string): Promise<Response> {
    const flags = deps.flags();
    const disabled = requireAccountsEnabled(flags);
    if (disabled) return disabled;
    assertUuid(accountId, "provider account");
    const existing = await deps.store.getOwnedAccount(ctx.userId, accountId);
    if (!existing || existing.status === "revoked") throw new NotFoundError("provider account", accountId);
    assertNotCustomProxy(existing);
    const providerDisabled = requireProviderEnabled(flags, existing.provider);
    if (providerDisabled) return providerDisabled;
    const teamBlocked = await requireProviderAllowedByTeam(ctx.userId, existing.provider);
    if (teamBlocked) return teamBlocked;
    const body = await readSensitiveJsonBody<Record<string, unknown>>(req);
    assertExactFields(body, ["label", "setup_token", "risk_ack_version"]);
    const riskAckVersion = parseReconnectRiskAcknowledgement(existing.risk_ack_version, body.risk_ack_version);
    if (typeof riskAckVersion !== "number") return riskAckVersion;
    if (existing.provider === "codex") {
      if (body.setup_token !== undefined) throw new ValidationError("Codex reconnect uses device sign-in");
      return beginCodexDeviceFlow(ctx, {
        label: parseLabel(body.label, existing.label),
        riskAckVersion,
        reconnectAccountId: accountId,
      });
    }
    const authEpoch = deriveProviderSubscriptionIdempotentUuid([
      "reconnect-epoch",
      accountId,
      requireIdempotencyKey(req),
    ]);
    if (existing.auth_epoch === authEpoch) {
      return jsonResponse({ account: maskProviderAccount(existing) });
    }
    if (!(await deps.validateClaudeCredentials({ setup_token: body.setup_token }).catch(() => false))) {
      return errorResponse(ProviderSubscriptionErrorCode.ConnectValidationFailed, 400);
    }
    // Re-read after the slow check: the team may have blocked the provider while
    // it ran, and nothing must be stored after that (as Codex completion does).
    const blockedDuringValidation = await requireProviderAllowedByTeam(ctx.userId, existing.provider);
    if (blockedDuringValidation) return blockedDuringValidation;
    let encryptedCredentials: string;
    try {
      encryptedCredentials = deps.encryptCredentials(
        {
          userId: ctx.userId,
          accountId,
          provider: existing.provider,
          authEpoch,
          envelopeVersion: PROVIDER_SUBSCRIPTION_ENVELOPE_VERSION,
        },
        { setup_token: body.setup_token },
      );
    } catch {
      return errorResponse(ProviderSubscriptionErrorCode.ConnectValidationFailed, 400);
    }
    const account = await deps.store.reconnectAccount({
      userId: ctx.userId,
      accountId,
      authEpoch,
      encryptedCredentials,
      riskAckVersion,
    });
    if (!account) return errorResponse(ProviderSubscriptionErrorCode.SelectionStale, 409);
    recordProviderAuthReconnect(existing.provider);
    return jsonResponse({ account });
  }

  async function startDeviceFlow(req: Request, ctx: AuthContext): Promise<Response> {
    const flags = deps.flags();
    const disabled = requireAccountsEnabled(flags) ?? requireProviderEnabled(flags, "codex");
    if (disabled) return disabled;
    const body = await readSensitiveJsonBody<Record<string, unknown>>(req);
    assertExactFields(body, ["provider", "label", "risk_ack_version", "account_id"]);
    if (parseProvider(body.provider) !== "codex") throw new ValidationError("Only Codex uses device sign-in");
    const teamBlocked = await requireProviderAllowedByTeam(ctx.userId, "codex");
    if (teamBlocked) return teamBlocked;
    let reconnectAccountId: string | null = null;
    let reconnectLabel: string | null = null;
    let existingRiskAckVersion: number | null = null;
    if (body.account_id !== undefined) {
      if (typeof body.account_id !== "string") throw new NotFoundError("provider account", "");
      assertUuid(body.account_id, "provider account");
      const existing = await deps.store.getOwnedAccount(ctx.userId, body.account_id);
      if (!existing || existing.provider !== "codex" || existing.status === "revoked") {
        throw new NotFoundError("provider account", body.account_id);
      }
      assertNotCustomProxy(existing);
      reconnectAccountId = body.account_id;
      reconnectLabel = existing.label;
      existingRiskAckVersion = existing.risk_ack_version;
    }
    const riskAckVersion =
      existingRiskAckVersion === null
        ? parseRiskAcknowledgement(body.risk_ack_version)
        : parseReconnectRiskAcknowledgement(existingRiskAckVersion, body.risk_ack_version);
    if (typeof riskAckVersion !== "number") return riskAckVersion;
    return beginCodexDeviceFlow(ctx, {
      label: body.label === undefined ? reconnectLabel : parseLabel(body.label, ""),
      riskAckVersion,
      reconnectAccountId,
    });
  }

  async function getDeviceFlow(_req: Request, ctx: AuthContext, flowId: string): Promise<Response> {
    const disabled = requireAccountsEnabled(deps.flags());
    if (disabled) return disabled;
    assertUuid(flowId, "device flow");
    const state = await deps.deviceFlows.get(ctx.userId, flowId);
    if (!state) throw new NotFoundError("device flow", flowId);
    if (state.status === "expired") {
      return errorResponse(ProviderSubscriptionErrorCode.DeviceFlowExpired, 410);
    }
    if (state.status === "cancelled") {
      return errorResponse(ProviderSubscriptionErrorCode.DeviceFlowCancelled, 409);
    }
    return jsonResponse({ flow: serializeFlow(state) });
  }

  async function cancelDeviceFlow(_req: Request, ctx: AuthContext, flowId: string): Promise<Response> {
    const disabled = requireAccountsEnabled(deps.flags());
    if (disabled) return disabled;
    assertUuid(flowId, "device flow");
    const owned = await deps.deviceFlows.get(ctx.userId, flowId);
    if (!owned) throw new NotFoundError("device flow", flowId);
    if (owned.status === "pending" && deps.isCodexDeviceFlowActive?.(flowId) === false) {
      return errorResponse(ProviderSubscriptionErrorCode.DeviceFlowUnavailable, 409);
    }
    if (deps.cancelCodexDeviceFlow) {
      try {
        await deps.cancelCodexDeviceFlow(flowId);
      } catch {
        return errorResponse(ProviderSubscriptionErrorCode.DeviceFlowUnavailable, 409);
      }
    }
    const state = await deps.deviceFlows.cancel(ctx.userId, flowId);
    if (!state) throw new NotFoundError("device flow", flowId);
    return jsonResponse({ flow: serializeFlow(state) });
  }

  async function eligibility(req: Request, ctx: AuthContext): Promise<Response> {
    const flags = deps.flags();
    const disabled = requireAccountsEnabled(flags);
    if (disabled) return disabled;
    const [allAccounts, toggles, customProxyEnabled, codexRoute] = await Promise.all([
      deps.store.listAccounts(ctx.userId),
      deps.loadAgentModelToggles(ctx.userId),
      deps.isCustomProxyEnabled(ctx.userId),
      deps.loadCodexRoute(ctx.userId, ctx.teamId ?? null),
    ]);
    // Same rule as turn selection: proxies stay connected but unused while the team flag is off.
    const accounts = customProxyEnabled
      ? allAccounts
      : allAccounts.filter((candidate) => candidate.connection_kind !== "custom_proxy");
    const requestedModel = new URL(req.url).searchParams.get("model");
    const requestedProvider = requestedModel ? providerForAgentModel(requestedModel) : null;
    if (requestedModel && !requestedProvider) throw new ValidationError("Unknown agent model");
    const providers = Object.fromEntries(
      (["claude", "codex"] as const).map((provider) => {
        const flagEnabled = provider === "claude" ? flags.claudeEnabled : flags.codexEnabled;
        const toggleEnabled =
          isAgentProviderEnabledForUser(toggles, provider) &&
          (requestedProvider !== provider ||
            (requestedModel !== null && isAgentModelEnabledForUser(toggles, provider, requestedModel)));
        const readyAccounts = accounts.filter(
          (candidate) => candidate.provider === provider && candidate.status === "ready",
        );
        const attentionAccounts = accounts.filter(
          (candidate) => candidate.provider === provider && candidate.status === "attention",
        );
        const disabledAccounts = accounts.filter(
          (candidate) => candidate.provider === provider && candidate.status === "disabled",
        );
        // Same rule as turn selection: a managed Codex route takes precedence over personal accounts.
        const managedRoute = provider === "codex" && isManagedCodexRoute(codexRoute);
        // The account the next turn is decided on, by turn selection's own pick:
        // the first ready account in the person's order, on every placement. This
        // read has no project, so it cannot know the placement: it applies the
        // floor every placement accepts. On a persistent runner that needs more,
        // the turn refuses with the terms card naming this same account
        // (`requiredProviderRiskAckVersion`); it never runs on another one.
        const pick = managedRoute
          ? null
          : pickProviderAuthAccount(readyAccounts, provider, PROVIDER_SUBSCRIPTION_MIN_RISK_ACK_VERSION);
        const account = pick && !pick.riskAckRequired ? pick.account : undefined;
        const attentionCode = attentionAccounts
          .map((candidate) => candidate.last_error_code)
          .find(
            (code): code is ProviderSubscriptionErrorCode =>
              typeof code === "string" && Object.hasOwn(PROVIDER_SUBSCRIPTION_ERROR_COPY, code),
          );
        const reason =
          !flagEnabled || !toggleEnabled
            ? ProviderSubscriptionErrorCode.ProviderDisabled
            : managedRoute
              ? null
              : !account && readyAccounts.length > 0
                ? ProviderSubscriptionErrorCode.RiskAckRequired
                : !account && attentionAccounts.length > 0
                  ? (attentionCode ?? ProviderSubscriptionErrorCode.AuthExpired)
                  : !account && disabledAccounts.length > 0
                    ? ProviderSubscriptionErrorCode.ProviderDisabled
                    : null;
        return [
          provider,
          {
            [PROVIDER_SUBSCRIPTION_ELIGIBILITY_RESPONSE_FIELD_NAMES.connectionEnabled]:
              flags.accountsEnabled && flagEnabled,
            eligible: flagEnabled && toggleEnabled && Boolean(account),
            reason,
            account_id: flagEnabled && toggleEnabled ? (account?.id ?? null) : null,
          },
        ];
      }),
    );
    return jsonResponse({ providers });
  }

  async function getProvenance(
    _req: Request,
    ctx: AuthContext,
    sessionId: string,
    messageId: string,
  ): Promise<Response> {
    assertUuid(sessionId, "agent session");
    assertUuid(messageId, "agent message");
    if (!deps.pool) throw new Error("Provider provenance pool is unavailable");
    const result = await deps.pool.query<ProviderAuthProvenanceRow>(
      `SELECT pas.auth_source,
              pas.provider,
              pas.funding_source,
              pas.account_label_snapshot,
              pas.selection_reason
         FROM provider_auth_selections pas
         JOIN agent_sessions s
           ON s.id = pas.agent_session_id
         JOIN agent_messages am
           ON am.id = pas.message_id
          AND am.session_id = pas.agent_session_id
        WHERE pas.agent_session_id = $1
          AND pas.message_id = $2
          AND pas.actor_user_id_snapshot = $3`,
      [sessionId, messageId, ctx.userId],
    );
    const provenance = result.rows[0];
    if (!provenance) throw new NotFoundError("provider auth provenance", messageId);

    const fields = PROVIDER_AUTH_PROVENANCE_RESPONSE_FIELD_NAMES;
    return jsonResponse({
      [fields.root]: {
        [fields.authSource]: provenance.auth_source,
        [fields.provider]: provenance.provider,
        [fields.fundingSource]: provenance.funding_source,
        [fields.accountLabel]: provenance.account_label_snapshot,
        [fields.fallbackReason]: provenance.selection_reason,
      },
    });
  }

  return {
    acknowledgeRisk,
    cancelDeviceFlow,
    create,
    createCustomProxy,
    disconnect,
    eligibility,
    getProvenance,
    getDeviceFlow,
    list,
    move,
    patch,
    reconnect,
    remainingUsage,
    startDeviceFlow,
    usage,
  };
}

export type ProviderSubscriptionAccountHandlers = ReturnType<typeof createProviderSubscriptionAccountHandlers>;
