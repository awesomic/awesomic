import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import type { AgentInterruptRegistry } from "@/agent/interrupts.ts";
import { isProviderAllowedForTeam, readTeamModelAllowlist } from "@/agent/model-capabilities/team-model-allowlist.ts";
import { createCodexAccountLock, createCodexAccountLockProbes } from "@/agent/provider-auth/codex-account-lock.ts";
import { loadUserCodexRoute } from "@/agent/provider-auth/managed-codex-route.ts";
import { recordProviderAuthReconnect } from "@/agent/provider-auth/metrics.ts";
import { parseStoredAgentModelToggles } from "@/agent/provider-auth/model-toggles.ts";
import { interruptProviderAccountEverywhere } from "@/agent/remote-stop.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  type ProviderAuthHostLease,
  validateClaudeSubscriptionSetupToken,
  withClaudeSubscriptionHostLease,
} from "@/integrations/claude-subscription-validation.ts";
import { CodexDeviceAuthRefusal, createCodexDeviceAuthManager } from "@/integrations/codex-device-auth.ts";
import { createCodexRateLimitsReader } from "@/integrations/codex-rate-limits.ts";
import { probeCustomProxy } from "@/integrations/custom-proxy-probe.ts";
import { isCustomProxyEnabledForUser } from "@/integrations/custom-proxy-team-flag.ts";
import { createProviderDeviceFlowStore } from "@/integrations/provider-device-flow.ts";
import {
  createProviderRemainingUsageService,
  createProviderRemainingUsageSource,
  type ProviderRemainingUsageService,
} from "@/integrations/provider-remaining-usage.ts";
import {
  ProviderSubscriptionErrorCode,
  providerSubscriptionFlags,
} from "@/integrations/provider-subscription-contract.ts";
import {
  encryptProviderSubscriptionCredentials,
  PROVIDER_SUBSCRIPTION_ENVELOPE_VERSION,
} from "@/integrations/provider-subscription-crypto.ts";
import { createProviderSubscriptionStore } from "@/integrations/provider-subscription-store.ts";
import { createLogger } from "@/shared/logger.ts";
import { type AuthContext, createAuthMiddleware } from "./middleware/auth.ts";
import { withErrorHandler } from "./middleware/error-handler.ts";
import { createProviderSubscriptionAccountHandlers } from "./routes/provider-subscription-accounts.ts";

export function createProviderSubscriptionComposition(
  pool: PgPool,
  redis: Redis,
  interruptRegistry?: AgentInterruptRegistry,
  options: {
    acquireHostProviderAuthLease?: () => Promise<ProviderAuthHostLease>;
    validateClaudeCredentials?: typeof validateClaudeSubscriptionSetupToken;
    probeCustomProxy?: typeof probeCustomProxy;
    remainingUsageService?: ProviderRemainingUsageService;
  } = {},
) {
  const store = createProviderSubscriptionStore(pool);
  const deviceFlows = createProviderDeviceFlowStore(redis);
  const log = createLogger("provider-subscription-auth");
  const remainingUsage =
    options.remainingUsageService ??
    createProviderRemainingUsageService({
      redis,
      source: createProviderRemainingUsageSource(pool),
      reader: createCodexRateLimitsReader(),
      acquireHostLease:
        options.acquireHostProviderAuthLease ??
        (async () => {
          throw new Error("Provider remaining usage host fence is unavailable");
        }),
      codexLock: createCodexAccountLock(redis, createCodexAccountLockProbes(pool)),
    });
  const codexDeviceAuth = createCodexDeviceAuthManager({
    ...(options.acquireHostProviderAuthLease ? { acquireHostLease: options.acquireHostProviderAuthLease } : {}),
    lifecycle: {
      completed: (userId, flowId) => deviceFlows.complete(userId, flowId).then(() => undefined),
      failed: async (userId, flowId, errorCode) => {
        await deviceFlows.fail(userId, flowId, errorCode);
        await deviceFlows.releaseClaim(userId, "codex", flowId);
      },
    },
    onComplete: async (input) => {
      // Re-read at completion: the team may have blocked Codex while the person
      // was approving the sign-in, and nothing must be stored after that.
      if (!isProviderAllowedForTeam(await readTeamModelAllowlist(pool, input.userId), "codex")) {
        throw new CodexDeviceAuthRefusal(ProviderSubscriptionErrorCode.TeamProviderBlocked);
      }
      const accountId = input.reconnectAccountId ?? randomUUID();
      const authEpoch = randomUUID();
      const encryptedCredentials = encryptProviderSubscriptionCredentials(
        {
          userId: input.userId,
          accountId,
          provider: "codex",
          authEpoch,
          envelopeVersion: PROVIDER_SUBSCRIPTION_ENVELOPE_VERSION,
        },
        input.authJson,
      );
      if (input.reconnectAccountId) {
        const existing = await store.getOwnedAccount(input.userId, accountId);
        if (!existing || existing.provider !== "codex" || existing.status === "revoked") {
          throw new Error("Codex reconnect account is unavailable");
        }
        const updated = await store.reconnectAccount({
          userId: input.userId,
          accountId,
          authEpoch,
          encryptedCredentials,
          riskAckVersion: input.riskAckVersion,
        });
        if (!updated) throw new Error("Codex reconnect could not be persisted");
        await remainingUsage.invalidate(input.userId, accountId, existing.auth_epoch);
        recordProviderAuthReconnect("codex");
        return;
      }
      await store.createAccount({
        accountId,
        authEpoch,
        userId: input.userId,
        provider: "codex",
        label: input.label,
        encryptedCredentials,
        riskAckVersion: input.riskAckVersion,
      });
    },
  });
  void codexDeviceAuth.startupSweep.catch(() => {
    log.warn("Codex auth-home root setup failed");
  });
  const validateClaudeCredentials = withClaudeSubscriptionHostLease(
    options.validateClaudeCredentials ?? validateClaudeSubscriptionSetupToken,
    options.acquireHostProviderAuthLease,
  );

  const handlers = createProviderSubscriptionAccountHandlers({
    pool,
    store,
    deviceFlows,
    flags: providerSubscriptionFlags,
    encryptCredentials: encryptProviderSubscriptionCredentials,
    validateClaudeCredentials,
    probeCustomProxy: options.probeCustomProxy ?? probeCustomProxy,
    isCustomProxyEnabled: (userId) => isCustomProxyEnabledForUser(pool, userId),
    loadAgentModelToggles: async (userId) => {
      const result = await pool.query<{ agent_model_toggles: unknown }>(
        `SELECT agent_model_toggles FROM users WHERE id = $1`,
        [userId],
      );
      return parseStoredAgentModelToggles(result.rows[0]?.agent_model_toggles ?? { providers: {}, models: {} });
    },
    loadCodexRoute: (userId, teamId) => loadUserCodexRoute(pool, userId, teamId),
    // Personal accounts follow the person's home team (COALESCE(users.team_id,
    // earliest membership), the same resolution billing uses); turns are still
    // checked against the project's team at admission.
    loadTeamModelAllowlist: (userId) => readTeamModelAllowlist(pool, userId),
    startCodexDeviceFlow: (input) => codexDeviceAuth.start(input),
    cancelCodexDeviceFlow: (flowId) => codexDeviceAuth.cancel(flowId),
    isCodexDeviceFlowActive: (flowId) => codexDeviceAuth.has(flowId),
    matchesCodexDeviceFlowIntent: (flowId, intent) => codexDeviceAuth.matchesIntent(flowId, intent),
    interruptProviderAccount: (accountId) =>
      interruptRegistry
        ? interruptProviderAccountEverywhere(interruptRegistry, redis, accountId, log)
        : Promise.resolve(0),
    loadRemainingUsage: (userId, accountId) => remainingUsage.get(userId, accountId),
    invalidateRemainingUsage: (userId, accountId, authEpoch) => remainingUsage.invalidate(userId, accountId, authEpoch),
  });
  const { withAuth } = createAuthMiddleware(pool);
  const accountId = (req: Request) => new URL(req.url).pathname.split("/")[2] ?? "";
  const provenanceIds = (req: Request) => {
    const [, , sessionId = "", messageId = ""] = new URL(req.url).pathname.split("/");
    return { sessionId, messageId };
  };
  const routes = {
    list: withErrorHandler(withAuth(handlers.list)),
    usage: withErrorHandler(withAuth(handlers.usage)),
    remainingUsage: withErrorHandler(
      withAuth((req: Request, ctx: AuthContext) => handlers.remainingUsage(req, ctx, accountId(req))),
    ),
    create: withErrorHandler(withAuth(handlers.create)),
    createCustomProxy: withErrorHandler(withAuth(handlers.createCustomProxy)),
    patch: withErrorHandler(withAuth((req: Request, ctx: AuthContext) => handlers.patch(req, ctx, accountId(req)))),
    disconnect: withErrorHandler(
      withAuth((req: Request, ctx: AuthContext) => handlers.disconnect(req, ctx, accountId(req))),
    ),
    move: withErrorHandler(withAuth((req: Request, ctx: AuthContext) => handlers.move(req, ctx, accountId(req)))),
    reconnect: withErrorHandler(
      withAuth((req: Request, ctx: AuthContext) => handlers.reconnect(req, ctx, accountId(req))),
    ),
    acknowledgeRisk: withErrorHandler(
      withAuth((req: Request, ctx: AuthContext) => handlers.acknowledgeRisk(req, ctx, accountId(req))),
    ),
    startDeviceFlow: withErrorHandler(withAuth(handlers.startDeviceFlow)),
    getDeviceFlow: withErrorHandler(
      withAuth((req: Request, ctx: AuthContext) => handlers.getDeviceFlow(req, ctx, accountId(req))),
    ),
    cancelDeviceFlow: withErrorHandler(
      withAuth((req: Request, ctx: AuthContext) => handlers.cancelDeviceFlow(req, ctx, accountId(req))),
    ),
    eligibility: withErrorHandler(withAuth(handlers.eligibility)),
    getProvenance: withErrorHandler(
      withAuth((req: Request, ctx: AuthContext) => {
        const ids = provenanceIds(req);
        return handlers.getProvenance(req, ctx, ids.sessionId, ids.messageId);
      }),
    ),
  };

  return {
    routes,
    async shutdown(): Promise<void> {
      await Promise.all([codexDeviceAuth.shutdown(), remainingUsage.shutdown()]);
    },
  };
}
