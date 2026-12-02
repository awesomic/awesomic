import { randomUUID } from "node:crypto";
import type { ProviderAuthInput } from "@/agent/providers/provider.ts";
import type { ClaudeUsageSnapshotStore } from "@/integrations/claude-usage-snapshot.ts";
import { type CustomProxyLookup, resolveCustomProxyAddresses } from "@/integrations/custom-proxy-probe.ts";
import { customProxyEgressDomains } from "@/integrations/custom-proxy-url.ts";
import {
  ProviderSubscriptionErrorCode,
  type ProviderSubscriptionErrorCode as ProviderSubscriptionErrorCodeValue,
  type ProviderSubscriptionProvider,
} from "@/integrations/provider-subscription-contract.ts";
import type { ProviderAuthSelectionRow } from "@/integrations/provider-subscription-store.ts";
import type { ProviderAuthContainmentRelease } from "@/queue/provider-auth-containment.ts";
import type { AgentFilesystemPolicy } from "@/runtime/agent-filesystem-policy.ts";
import type { RuntimeBackendKind } from "@/runtime/runtime-wire.ts";
import type { ProviderProcessGeneration, ProviderProcessGenerationReceipt, SandboxHandle } from "@/sandbox/backend.ts";
import { PROJECT_VM_SESSION_CEILING_MS } from "@/sandbox/timeout-deadline.ts";
import { createLogger, formatErrorChain } from "@/shared/logger.ts";
import type { CodexAccountLock, CodexAccountLockLease } from "./codex-account-lock.ts";
import { ProviderSubscriptionTurnError } from "./errors.ts";
import { classifyProviderSubscriptionFailure } from "./failure-classifier.ts";
import { recordProviderAuthFailure, recordProviderAuthRefreshCasConflict } from "./metrics.ts";
import type { ProviderCredentialLease, ProviderCredentialMaterializer } from "./provider-credential-materializer.ts";
import {
  isMaterializationRuntimeKind,
  type PreparedProviderCredential,
  type ProviderAuthRuntimeStore,
} from "./runtime-store.ts";
import type { ChildProxyParams, ProviderAuthSelectionResolver } from "./selection.ts";

export type ActiveProviderAuthTurn =
  | { source: "studio"; providerAuth: ProviderAuthInput }
  | {
      source: "custom_proxy";
      providerAuth: ProviderAuthInput;
      provider: "claude" | "codex";
      accountId: string;
      authEpoch: string;
      egressLease: { restore(): Promise<void> } | null;
      killSwitchTimer: ReturnType<typeof setInterval> | null;
    }
  | {
      source: "user_subscription";
      providerAuth: ProviderAuthInput;
      prepared: PreparedProviderCredential;
      credentialLease: ProviderCredentialLease;
      lockLease: CodexAccountLockLease | null;
      killSwitchTimer: ReturnType<typeof setInterval> | null;
      runtimeKind: RuntimeBackendKind;
      processGeneration: ProviderProcessGeneration | null;
    };

type ProviderUsageWindowsRecorder = NonNullable<
  Extract<ProviderAuthInput, { source: "user_subscription" }>["recordUsageWindows"]
>;

export const PROVIDER_AUTH_MATERIALIZATION_PREPARE_TIMEOUT_MS = 10_000;

const log = createLogger("provider-auth");

/**
 * Whether turns sharing one personal subscription account must be serialized.
 * Codex refreshes and persists mutable auth.json state, so its turns hold the
 * account lock. Claude subscription auth is an immutable setup token and each
 * turn receives its own config/state root, so independent Claude chats run
 * concurrently. Every provider must declare its mode; anything not explicitly
 * "concurrent" takes the lock.
 */
const SUBSCRIPTION_ACCOUNT_TURN_MODE = {
  claude: "concurrent",
  codex: "serialized",
} as const satisfies Readonly<Record<ProviderSubscriptionProvider, "concurrent" | "serialized">>;

export function createProviderAuthRuntime(input: {
  selectionResolver: ProviderAuthSelectionResolver;
  runtimeStore: Pick<
    ProviderAuthRuntimeStore,
    | "persistCodexRefresh"
    | "prepareCustomProxyCredential"
    | "prepareMaterializationCredential"
    | "recordFailure"
    | "recordSuccess"
    | "releaseMaterialization"
  >;
  materializer: ProviderCredentialMaterializer;
  /** Codex account lock; Claude subscription turns use per-turn auth/state and do not need it. */
  codexLock: Pick<CodexAccountLock, "acquire">;
  killSwitchPollMs?: number;
  materializationPrepareTimeoutMs?: number;
  /** DNS resolver for the per-turn proxy address check; tests inject a fake. */
  lookupProxyHost?: CustomProxyLookup;
  /** Where a Claude subscription turn saves the usage Claude Code reports, for Agent Settings to show. */
  claudeUsageSnapshots?: Pick<ClaudeUsageSnapshotStore, "record">;
}) {
  /**
   * Claude reports subscription usage only to its own client mid-turn, so a
   * Claude subscription turn saves each report for its account. Codex usage is
   * read live from the account instead. The write is best-effort: a failed save
   * leaves the previous report in place and never touches the turn.
   */
  function usageWindowsRecorder(prepared: PreparedProviderCredential): ProviderUsageWindowsRecorder | undefined {
    const store = input.claudeUsageSnapshots;
    if (!store || prepared.provider !== "claude") return undefined;
    return (windows) => {
      void store
        .record({
          userId: prepared.actorUserId,
          accountId: prepared.accountId,
          authEpoch: prepared.authEpoch,
          windows,
        })
        .catch((error: unknown) => {
          log.warn("claude usage snapshot write failed", { account_id: prepared.accountId, error: String(error) });
        });
    };
  }

  async function withinTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        promise,
        new Promise<T>((_, reject) => {
          timer = setTimeout(() => reject(new Error(message)), Math.max(1, timeoutMs));
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function recordFailureWithRetry(value: {
    accountId: string;
    authEpoch: string;
    provider: "claude" | "codex";
    code: ProviderSubscriptionErrorCodeValue;
    selectionId?: string;
    generation?: string;
  }): Promise<boolean> {
    recordProviderAuthFailure(value.provider, value.code);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        if (await input.runtimeStore.recordFailure(value)) return true;
      } catch {
        // Retry only the same epoch-fenced functional outcome write.
      }
    }
    return false;
  }

  function startKillSwitch(provider: "claude" | "codex", abortController: AbortController) {
    if (!input.selectionResolver.isProviderFeatureEnabled) return null;
    const timer = setInterval(
      () => {
        if (!input.selectionResolver.isProviderFeatureEnabled?.(provider)) {
          abortController.abort(new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.ProviderDisabled));
        }
      },
      Math.max(1, input.killSwitchPollMs ?? 1_000),
    );
    timer.unref?.();
    return timer;
  }

  async function materializeCustomProxy(params: {
    selection: ProviderAuthSelectionRow;
    model: string;
    runtimeKind: RuntimeBackendKind;
    sandbox: SandboxHandle | null;
    abortController: AbortController;
  }): Promise<ActiveProviderAuthTurn> {
    const { selection } = params;
    if (!selection.account_id_snapshot || !selection.auth_epoch_snapshot) {
      throw new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.SelectionStale);
    }
    let egressLease: { restore(): Promise<void> } | null = null;
    try {
      if (!(await input.selectionResolver.isPersonalSelectionStillEligible({ selection, model: params.model }))) {
        throw new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.SelectionStale);
      }
      const prepared = await withinTimeout(
        input.runtimeStore.prepareCustomProxyCredential({ selectionId: selection.id, runtimeKind: params.runtimeKind }),
        input.materializationPrepareTimeoutMs ?? PROVIDER_AUTH_MATERIALIZATION_PREPARE_TIMEOUT_MS,
        "Provider auth credential preparation timed out",
      );
      // Connect-time validation is not enough: the owner controls the DNS name and
      // could rebind it after connecting, so every turn re-runs the same address
      // policy before any lane receives the proxy env. A failed check leaves the
      // account in `ready` with `proxy_url_invalid` as its last error.
      const resolved = await resolveCustomProxyAddresses(new URL(prepared.baseUrl).hostname, input.lookupProxyHost);
      if (!resolved.ok) throw new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.ProxyUrlInvalid);
      egressLease = (await params.sandbox?.allowProviderEgress?.(customProxyEgressDomains(prepared.baseUrl))) ?? null;
      return {
        source: "custom_proxy",
        providerAuth: {
          source: "custom_proxy",
          provider: prepared.provider,
          baseUrl: prepared.baseUrl,
          token: prepared.token,
          redactionValues: [prepared.token],
        },
        provider: prepared.provider,
        accountId: prepared.accountId,
        authEpoch: prepared.authEpoch,
        egressLease,
        killSwitchTimer: startKillSwitch(prepared.provider, params.abortController),
      };
    } catch (error) {
      await egressLease?.restore().catch(() => undefined);
      const code =
        error instanceof ProviderSubscriptionTurnError ? error.code : ProviderSubscriptionErrorCode.MaterializeFailed;
      await recordFailureWithRetry({
        accountId: selection.account_id_snapshot,
        authEpoch: selection.auth_epoch_snapshot,
        provider: selection.provider,
        code,
      });
      throw error instanceof ProviderSubscriptionTurnError ? error : new ProviderSubscriptionTurnError(code);
    }
  }

  async function resolveSelection(params: {
    messageId: string;
    sessionId: string;
    taskId: string;
    provider: "claude" | "codex";
    model: string;
    personalAuthEligible: boolean;
    authSourceOverride?: "studio";
    managedCodexRoute?: boolean;
    runtimeBackendKind: RuntimeBackendKind;
  }): Promise<{
    selection: ProviderAuthSelectionRow | null;
    resetProviderContinuity: boolean;
    riskAckRequired?: true;
    riskAckAccountId?: string;
  }> {
    const resolution = await input.selectionResolver.resolve(params);
    return {
      selection: resolution.selection,
      resetProviderContinuity: resolution.resetProviderContinuity,
      ...(resolution.enabled && resolution.riskAckRequired ? { riskAckRequired: true as const } : {}),
      ...(resolution.enabled && resolution.riskAckAccountId ? { riskAckAccountId: resolution.riskAckAccountId } : {}),
    };
  }

  /**
   * A sub-agent's own proxy, or null when the child stays on Studio's funding.
   * The proxy goes through the root's per-turn path (eligibility, address
   * check, egress, kill switch), and `finalize` closes it like a root turn's.
   */
  async function materializeChildProxy(
    params: ChildProxyParams & { sandbox: SandboxHandle | null; abortController: AbortController },
  ): Promise<{ selection: ProviderAuthSelectionRow; active: ActiveProviderAuthTurn } | null> {
    const selection = await input.selectionResolver.resolveChildProxy(params);
    if (!selection) return null;
    const active = await materializeCustomProxy({
      selection,
      model: params.model,
      runtimeKind: params.runtimeBackendKind,
      sandbox: params.sandbox,
      abortController: params.abortController,
    });
    return { selection, active };
  }

  async function materialize(params: {
    selection: ProviderAuthSelectionRow | null;
    model: string;
    taskId: string;
    sessionId: string;
    runtimeKind: RuntimeBackendKind;
    cwd: string;
    filesystemPolicy?: AgentFilesystemPolicy;
    sandbox: SandboxHandle | null;
    warmLeaseOwned: boolean;
    abortController: AbortController;
    exclusiveRuntimeLease?: boolean;
    runtimeServerId?: string | null;
    sandboxName?: string | null;
  }): Promise<ActiveProviderAuthTurn> {
    if (!params.selection || params.selection.auth_source === "studio") {
      return { source: "studio", providerAuth: { source: "studio" } };
    }
    if (params.selection.auth_source === "custom_proxy") {
      return materializeCustomProxy({ ...params, selection: params.selection });
    }
    if (!isMaterializationRuntimeKind(params.runtimeKind)) {
      log.warn("provider auth materialization runtime kind is unsupported", { runtime_kind: params.runtimeKind });
      throw new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.MaterializeFailed);
    }
    if (params.runtimeKind === "vercel" && (!params.warmLeaseOwned || !params.sandbox)) {
      throw new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.MaterializeFailed);
    }
    if (
      !(await input.selectionResolver.isPersonalSelectionStillEligible({
        selection: params.selection,
        model: params.model,
      }))
    ) {
      throw new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.SelectionStale);
    }
    if (!params.selection.account_id_snapshot || !params.selection.auth_epoch_snapshot) {
      throw new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.SelectionStale);
    }

    const lockLease =
      SUBSCRIPTION_ACCOUNT_TURN_MODE[params.selection.provider] === "concurrent"
        ? null
        : await input.codexLock.acquire({
            accountId: params.selection.account_id_snapshot,
            authEpoch: params.selection.auth_epoch_snapshot,
            sessionId: params.sessionId,
            runtime: { kind: params.runtimeKind, sandboxName: params.sandboxName ?? null },
          });
    let prepared: PreparedProviderCredential | null = null;
    let credentialLease: ProviderCredentialLease | null = null;
    let processGeneration: ProviderProcessGeneration | null = null;
    let providerProcessGenerationFactoryFailed = false;
    try {
      const generation = randomUUID();
      const startedAt = new Date();
      prepared = await withinTimeout(
        input.runtimeStore.prepareMaterializationCredential({
          selectionId: params.selection.id,
          generation,
          startedAt,
          expiresAt: new Date(startedAt.getTime() + PROJECT_VM_SESSION_CEILING_MS + 60_000),
          runtimeKind: params.runtimeKind,
          runtimeServerId: params.runtimeServerId ?? null,
          sandboxName: params.sandboxName ?? null,
        }),
        input.materializationPrepareTimeoutMs ?? PROVIDER_AUTH_MATERIALIZATION_PREPARE_TIMEOUT_MS,
        "Provider auth credential preparation timed out",
      );
      if (params.runtimeKind === "vercel") {
        const generationFactory = params.sandbox?.createProviderProcessGeneration;
        if (!generationFactory) {
          providerProcessGenerationFactoryFailed = true;
          throw new Error("Provider process generation is unavailable");
        }
        try {
          processGeneration = await generationFactory.call(params.sandbox, {
            taskId: params.taskId,
            actorUserId: prepared.actorUserId,
            sessionId: params.sessionId,
            materializationGeneration: prepared.materializationGeneration,
          });
          // A new generation exists only after this chat's leftover generations were killed.
          lockLease?.confirmLeftoversGone();
        } catch (error) {
          providerProcessGenerationFactoryFailed = true;
          throw error;
        }
      }
      credentialLease = await input.materializer.materialize({
        provider: prepared.provider,
        scopeId: params.sessionId,
        runtimeKind: params.runtimeKind,
        cwd: params.cwd,
        filesystemPolicy: params.filesystemPolicy,
        sandbox: params.sandbox,
        credential: prepared.credential,
        exclusiveRuntimeLease: params.exclusiveRuntimeLease,
        marker: {
          version: 1,
          generation,
          selectionId: params.selection.id,
          accountId: params.selection.account_id_snapshot,
          authEpoch: params.selection.auth_epoch_snapshot,
          provider: params.selection.provider,
          runtimeKind: params.runtimeKind,
        },
      });
      const killSwitchTimer = startKillSwitch(prepared.provider, params.abortController);
      const recordUsageWindows = usageWindowsRecorder(prepared);
      return {
        source: "user_subscription",
        providerAuth: recordUsageWindows
          ? { ...credentialLease.adapterInput, recordUsageWindows }
          : credentialLease.adapterInput,
        prepared,
        credentialLease,
        lockLease,
        killSwitchTimer,
        runtimeKind: params.runtimeKind,
        processGeneration,
      };
    } catch (error) {
      const code =
        error instanceof ProviderSubscriptionTurnError ? error.code : ProviderSubscriptionErrorCode.MaterializeFailed;
      let releaseBlocked =
        (error instanceof ProviderSubscriptionTurnError && error.releaseBlocked) ||
        providerProcessGenerationFactoryFailed;
      let retryCredentialRelease =
        error instanceof ProviderSubscriptionTurnError ? error.retryCredentialRelease : undefined;
      if (credentialLease && !releaseBlocked) {
        await credentialLease.release().catch(() => {
          releaseBlocked = true;
          retryCredentialRelease = () => credentialLease?.release() ?? Promise.resolve();
        });
      }
      if (prepared && !releaseBlocked) {
        await input.runtimeStore
          .releaseMaterialization({
            selectionId: prepared.selectionId,
            generation: prepared.materializationGeneration,
          })
          .catch(() => undefined);
      }
      await recordFailureWithRetry({
        accountId: params.selection.account_id_snapshot,
        authEpoch: params.selection.auth_epoch_snapshot,
        provider: params.selection.provider,
        code,
        ...(prepared ? { selectionId: prepared.selectionId, generation: prepared.materializationGeneration } : {}),
      });
      if (releaseBlocked && prepared) {
        const retainedPrepared = prepared;
        const releaseContainment: ProviderAuthContainmentRelease = async ({
          runtimeDestroyed = false,
          retirementQueued = false,
          retirementServerId,
        } = {}) => {
          if (retirementQueued) {
            if (!retirementServerId) throw new Error("Runtime retirement server id is required");
            if (lockLease && !lockLease.transferToRetiredRuntime) {
              throw new Error("Codex account lock retirement transfer is unavailable");
            }
            await lockLease?.transferToRetiredRuntime?.(retirementServerId);
            return;
          }
          if (providerProcessGenerationFactoryFailed && !runtimeDestroyed) {
            throw new Error("Provider process generation reconciliation requires exact runtime destruction");
          }
          if (!runtimeDestroyed) {
            if (!retryCredentialRelease) throw new Error("Provider credential release retry is unavailable");
            await retryCredentialRelease();
          }
          await input.runtimeStore.releaseMaterialization({
            selectionId: retainedPrepared.selectionId,
            generation: retainedPrepared.materializationGeneration,
          });
          if (runtimeDestroyed) lockLease?.confirmLeftoversGone();
          await lockLease?.release();
        };
        throw new ProviderSubscriptionTurnError(code, { releaseBlocked: true, releaseContainment });
      }
      await lockLease?.release().catch(() => undefined);
      if (error instanceof ProviderSubscriptionTurnError) throw error;
      throw new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.MaterializeFailed);
    }
  }

  async function finalize(
    active: ActiveProviderAuthTurn | null,
    outcome: {
      successful: boolean;
      errorMessage?: string | null;
      errorCode?: ProviderSubscriptionErrorCodeValue | null;
      processCompletionReceipt?: ProviderProcessGenerationReceipt | null;
    },
  ): Promise<{
    statusWriteFailed?: true;
    credentialReleaseFailed?: true;
    releaseContainment?: ProviderAuthContainmentRelease;
  }> {
    if (!active || active.source === "studio") return {};
    if (active.source === "custom_proxy") {
      if (active.killSwitchTimer) clearInterval(active.killSwitchTimer);
      let credentialReleaseFailed = false;
      await active.egressLease?.restore().catch(() => {
        credentialReleaseFailed = true;
      });
      const code =
        outcome.errorCode ?? (outcome.errorMessage ? classifyProviderSubscriptionFailure(outcome.errorMessage) : null);
      let statusWriteFailed = false;
      if (code) {
        statusWriteFailed = !(await recordFailureWithRetry({ ...active, code }));
      } else if (outcome.successful) {
        await input.runtimeStore.recordSuccess(active).catch(() => undefined);
      }
      return {
        ...(statusWriteFailed ? { statusWriteFailed: true as const } : {}),
        ...(credentialReleaseFailed ? { credentialReleaseFailed: true as const } : {}),
      };
    }
    if (active.killSwitchTimer) clearInterval(active.killSwitchTimer);

    let statusWriteFailed = false;
    let credentialReleaseFailed = false;
    let releaseContainment: ProviderAuthContainmentRelease | undefined;
    const outcomeCode =
      outcome.errorCode ?? (outcome.errorMessage ? classifyProviderSubscriptionFailure(outcome.errorMessage) : null);
    if (active.runtimeKind === "vercel" && !active.processGeneration?.accepts(outcome.processCompletionReceipt)) {
      const releaseAuthority = () =>
        input.runtimeStore.releaseMaterialization({
          selectionId: active.prepared.selectionId,
          generation: active.prepared.materializationGeneration,
        });
      return {
        credentialReleaseFailed: true,
        releaseContainment: async ({ runtimeDestroyed = false } = {}) => {
          if (!runtimeDestroyed) throw new Error("Provider process completion is not attested");
          await active.credentialLease.releaseAfterRuntimeDestroyed();
          await releaseAuthority();
          await active.lockLease?.release();
          active.lockLease = null;
        },
      };
    }
    try {
      if (active.prepared.provider === "codex") {
        try {
          const refresh = await active.credentialLease.readCodexRefresh();
          if (refresh) {
            const refreshResult = await input.runtimeStore.persistCodexRefresh({
              prepared: active.prepared,
              nextAuthJson: refresh,
            });
            if (refreshResult === "conflict") recordProviderAuthRefreshCasConflict();
          }
        } catch (error) {
          // Studio failed to read back or store Codex's session file (crashed CLI, stopped sandbox,
          // a new auth.json field). That is Studio's failure, not proof the login is gone, so the
          // account is not marked. If Codex rotated its refresh token this turn, the saved one is
          // now spent and a later turn reports the provider's refusal as an ordinary auth_expired.
          log.warn("codex refreshed auth was not read back after the turn", {
            accountId: active.prepared.accountId,
            selectionId: active.prepared.selectionId,
            errorName: error instanceof Error ? error.name : typeof error,
            errorCode: error instanceof ProviderSubscriptionTurnError ? error.code : undefined,
          });
        }
      }

      if (outcomeCode) {
        statusWriteFailed = !(await recordFailureWithRetry({
          accountId: active.prepared.accountId,
          authEpoch: active.prepared.authEpoch,
          provider: active.prepared.provider,
          code: outcomeCode,
          selectionId: active.prepared.selectionId,
          generation: active.prepared.materializationGeneration,
        }));
      } else if (outcome.successful) {
        await input.runtimeStore
          .recordSuccess({
            accountId: active.prepared.accountId,
            authEpoch: active.prepared.authEpoch,
          })
          .catch(() => undefined);
      }
    } finally {
      await (active.runtimeKind === "vercel"
        ? active.credentialLease.releaseAfterProcessGenerationEmpty()
        : active.credentialLease.release()
      ).catch((error: unknown) => {
        credentialReleaseFailed = true;
        // The turn then retires its runtime (`provider_auth_cleanup_failed`); this line is the only cause.
        log.error("personal provider credential release failed", {
          selectionId: active.prepared.selectionId,
          generation: active.prepared.materializationGeneration,
          runtimeKind: active.runtimeKind,
          error: formatErrorChain(error),
          // Release collects every failed step; each one is its own cause.
          ...(error instanceof AggregateError ? { errors: error.errors.map((step) => formatErrorChain(step)) } : {}),
        });
      });
      const releaseAuthority = () =>
        input.runtimeStore.releaseMaterialization({
          selectionId: active.prepared.selectionId,
          generation: active.prepared.materializationGeneration,
        });
      if (!credentialReleaseFailed) {
        await releaseAuthority().catch((error: unknown) => {
          credentialReleaseFailed = true;
          log.error("personal provider materialization release failed", {
            selectionId: active.prepared.selectionId,
            generation: active.prepared.materializationGeneration,
            error: formatErrorChain(error),
          });
        });
      }
      if (credentialReleaseFailed) {
        releaseContainment = async ({
          runtimeDestroyed = false,
          retirementQueued = false,
          retirementServerId,
        } = {}) => {
          if (retirementQueued) {
            if (!retirementServerId) throw new Error("Runtime retirement server id is required");
            if (active.lockLease && !active.lockLease.transferToRetiredRuntime) {
              throw new Error("Codex account lock retirement transfer is unavailable");
            }
            await active.lockLease?.transferToRetiredRuntime?.(retirementServerId);
            active.lockLease = null;
            return;
          }
          if (!runtimeDestroyed) await active.credentialLease.release();
          await releaseAuthority();
          await active.lockLease?.release();
          active.lockLease = null;
        };
      } else {
        await active.lockLease?.release().catch(() => undefined);
        active.lockLease = null;
      }
    }
    return {
      ...(statusWriteFailed ? { statusWriteFailed: true as const } : {}),
      ...(credentialReleaseFailed ? { credentialReleaseFailed: true as const } : {}),
      ...(releaseContainment ? { releaseContainment } : {}),
    };
  }

  function hasChildProxy(params: ChildProxyParams): Promise<boolean> {
    return input.selectionResolver.hasChildProxy(params);
  }

  return { finalize, hasChildProxy, materialize, materializeChildProxy, resolveSelection };
}

export type ProviderAuthRuntime = ReturnType<typeof createProviderAuthRuntime>;
