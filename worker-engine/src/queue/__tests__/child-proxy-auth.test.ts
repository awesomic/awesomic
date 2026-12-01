import { describe, expect, mock, test } from "bun:test";
import type { ActiveProviderAuthTurn } from "@/agent/provider-auth/runtime.ts";
import type { ProviderAuthSelectionRow } from "@/integrations/provider-subscription-store.ts";
import type { CostAggregator, UsageContext } from "@/monitoring/cost-aggregator.ts";
import { createCursorFusionWorkerHooks } from "@/queue/cursor-fusion-worker.ts";
import type { Logger } from "@/shared/logger.ts";

const log = { debug() {}, info() {}, warn() {}, error() {} } as unknown as Logger;

const ACTOR_ID = "10000000-0000-4000-8000-000000000001";
const CHILD_SELECTION_ID = "71000000-0000-4000-8000-000000000007";
const STUDIO_CTX: UsageContext = {
  sessionId: "session-1",
  turnMessageId: "message-1",
  actorUserId: ACTOR_ID,
  providerAuthSelectionId: "root-selection",
  authSource: "studio",
  fundingSource: "studio",
};
const ACTIVE_PROXY: ActiveProviderAuthTurn = {
  source: "custom_proxy",
  providerAuth: {
    source: "custom_proxy",
    provider: "codex",
    baseUrl: "https://proxy.example.com/v1",
    token: "proxy-token",
    redactionValues: ["proxy-token"],
  },
  provider: "codex",
  accountId: "81000000-0000-4000-8000-000000000008",
  authEpoch: "60000000-0000-4000-8000-000000000006",
  egressLease: null,
  killSwitchTimer: null,
};

type FinalizeResult = Record<string, unknown>;

/** The proxy turn with a real egress widening, counting how often it was restored. */
function withLease(): { active: ActiveProviderAuthTurn; restores: () => number } {
  let restored = 0;
  return {
    active: {
      ...ACTIVE_PROXY,
      egressLease: {
        async restore() {
          restored += 1;
        },
      },
    } as ActiveProviderAuthTurn,
    restores: () => restored,
  };
}

function harness(
  childProxy: boolean,
  finalizeResult: FinalizeResult | Error | ((active: ActiveProviderAuthTurn) => Promise<FinalizeResult>) = {},
  active: ActiveProviderAuthTurn = ACTIVE_PROXY,
) {
  const hasChildProxy = mock(async (..._args: unknown[]) => childProxy);
  const finalizationFailures: unknown[] = [];
  const materializeChildProxy = mock(async () =>
    childProxy
      ? {
          selection: { id: CHILD_SELECTION_ID, actor_user_id_snapshot: ACTOR_ID } as ProviderAuthSelectionRow,
          active,
        }
      : null,
  );
  const finalize = mock(async (...args: unknown[]) => {
    if (finalizeResult instanceof Error) throw finalizeResult;
    if (typeof finalizeResult === "function") return finalizeResult(args[0] as ActiveProviderAuthTurn);
    return finalizeResult;
  });
  const recordTokenUsageAttempt = mock(async (..._args: unknown[]) => ({ entry: {}, inserted: true }));
  const spend = new Map<string, number>();
  const hooks = createCursorFusionWorkerHooks({
    sessionId: "session-1",
    messageId: "message-1",
    attemptIndex: 1,
    taskProjectId: null,
    abort() {},
    signal: new AbortController().signal,
    onPaused() {},
    rootBudgetPaused: false,
    prompt: "Draft",
    hasVideoContext: false,
    hasImageAttachment: false,
    skillSlugs: [],
    bindingLocked: false,
    recordChildSpend: (occurrenceId, _provider, usd) => spend.set(occurrenceId, usd),
    requestBudgetPauseIfNeeded() {},
    costAggregator: { recordTokenUsageAttempt, getSessionCostUsd: () => 0 } as unknown as CostAggregator,
    sessionCostGuardEnabled: false,
    observeAdminCost() {},
    studioUsageCtx: STUDIO_CTX,
    childProxy: {
      runtime: { hasChildProxy, materializeChildProxy, finalize },
      taskId: "task-1",
      personalAuthEligible: true,
      runtimeBackendKind: "vercel",
      onFinalizationFailure: (failure) => finalizationFailures.push(failure),
    },
    thinProviderId: null,
    log,
  });
  const resolve = (request: Parameters<NonNullable<typeof hooks.resolveAgentCallProviderAuth>>[0]) => {
    if (!hooks.resolveAgentCallProviderAuth) throw new Error("the turn's hooks must resolve a child's own proxy");
    return hooks.resolveAgentCallProviderAuth(request);
  };
  return {
    resolve,
    hooks,
    hasChildProxy,
    materializeChildProxy,
    finalize,
    finalizationFailures,
    recordTokenUsageAttempt,
    spend,
  };
}

const codexChild = {
  occurrenceId: "occ-codex",
  billingOccurrenceKey: "run_agent:message-1:occ-codex",
  provider: "codex" as const,
  model: "gpt-6-astra",
};
const codexUsage = { ...codexChild, inputTokens: 1000, outputTokens: 200, costUsd: 0.4 };

describe("a sub-agent's own proxy in the worker", () => {
  test("a Codex child on the person's proxy bills them, not Studio, under its own selection", async () => {
    const { resolve, hooks, materializeChildProxy, finalize, recordTokenUsageAttempt, spend } = harness(true);
    const abortController = new AbortController();

    const auth = await resolve({ ...codexChild, sandbox: null, abortController });
    expect(auth?.providerAuth).toBe(ACTIVE_PROXY.providerAuth);
    expect(materializeChildProxy).toHaveBeenCalledWith({
      messageId: "message-1",
      sessionId: "session-1",
      taskId: "task-1",
      personalAuthEligible: true,
      managedCodexRoute: false,
      runtimeBackendKind: "vercel",
      provider: "codex",
      model: "gpt-6-astra",
      sandbox: null,
      abortController,
    });

    await hooks.onAgentCallUsageDelta(codexUsage);
    expect(spend.get("occ-codex")).toBe(0);
    await hooks.onAgentCallUsage(codexUsage);
    expect(spend.get("occ-codex")).toBe(0);
    expect(recordTokenUsageAttempt.mock.calls[0]?.[4]).toEqual({
      ...STUDIO_CTX,
      providerAuthSelectionId: CHILD_SELECTION_ID,
      actorUserId: ACTOR_ID,
      authSource: "custom_proxy",
      fundingSource: "personal_subscription",
    });

    await auth?.finalize({ successful: true, errorMessage: null });
    expect(finalize).toHaveBeenCalledWith(ACTIVE_PROXY, { successful: true, errorMessage: null });
  });

  test("a child without a proxy, or on a provider with none, stays Studio-funded as before", async () => {
    const { resolve, hooks, materializeChildProxy, recordTokenUsageAttempt, spend } = harness(false);
    const abortController = new AbortController();

    expect(await resolve({ ...codexChild, sandbox: null, abortController })).toBeNull();
    expect(
      await resolve({
        ...codexChild,
        provider: "cursor",
        sandbox: null,
        abortController,
      }),
    ).toBeNull();
    expect(materializeChildProxy).toHaveBeenCalledTimes(1);

    await hooks.onAgentCallUsage(codexUsage);
    expect(spend.get("occ-codex")).toBe(0.4);
    expect(recordTokenUsageAttempt.mock.calls[0]?.[4]).toEqual(STUDIO_CTX);
  });

  test("a proxy child whose turn did not close cleanly is contained like a root turn", async () => {
    const abortController = new AbortController();
    const unrestored = harness(true, { credentialReleaseFailed: true });
    await (await unrestored.resolve({ ...codexChild, sandbox: null, abortController }))?.finalize({
      successful: true,
      errorMessage: null,
    });
    expect(unrestored.finalizationFailures).toEqual([{ credentialReleaseFailed: true }]);

    // A finalize that threw before the egress came back leaves it widened.
    const thrown = harness(true, new Error("network policy write failed"), withLease().active);
    await (await thrown.resolve({ ...codexChild, sandbox: null, abortController }))?.finalize({
      successful: false,
      errorMessage: "boom",
    });
    expect(thrown.finalizationFailures).toEqual([{ statusWriteFailed: true }, { credentialReleaseFailed: true }]);

    // With no egress widened there is nothing left open: a throw is a status-write failure only.
    const thrownNoLease = harness(true, new Error("status write failed"));
    await (await thrownNoLease.resolve({ ...codexChild, sandbox: null, abortController }))?.finalize({
      successful: false,
      errorMessage: "boom",
    });
    expect(thrownNoLease.finalizationFailures).toEqual([{ statusWriteFailed: true }]);

    const late = harness(true, {}, withLease().active);
    (await late.resolve({ ...codexChild, sandbox: null, abortController }))?.abandon();
    expect(late.finalizationFailures).toEqual([{ credentialReleaseFailed: true }]);

    const clean = harness(true);
    await (await clean.resolve({ ...codexChild, sandbox: null, abortController }))?.finalize({
      successful: true,
      errorMessage: null,
    });
    expect(clean.finalizationFailures).toEqual([]);
  });

  test("a stop deadline that only caught the account status write does not contain the turn", async () => {
    const abortController = new AbortController();
    const { active, restores } = withLease();
    let statusWriteStarted!: () => void;
    const started = new Promise<void>((done) => {
      statusWriteStarted = done;
    });
    let statusWritten!: () => void;
    const { resolve, finalizationFailures } = harness(
      true,
      async (closing) => {
        if (closing.source === "custom_proxy") await closing.egressLease?.restore();
        await new Promise<void>((done) => {
          statusWritten = done;
          statusWriteStarted();
        });
        return {};
      },
      active,
    );
    const child = await resolve({ ...codexChild, sandbox: null, abortController });
    const closing = child?.finalize({ successful: true, errorMessage: null });
    await started;
    expect(restores()).toBe(1);
    // The runner's deadline passes while the slow status write is still running.
    child?.abandon();
    expect(finalizationFailures).toEqual([]);
    statusWritten();
    await closing;
    expect(finalizationFailures).toEqual([]);
  });

  test("a child abandoned before its egress came back is contained once, however its finalize ends", async () => {
    const abortController = new AbortController();
    const { resolve, finalizationFailures } = harness(true, { credentialReleaseFailed: true }, withLease().active);
    const child = await resolve({ ...codexChild, sandbox: null, abortController });
    const closing = child?.finalize({ successful: false, errorMessage: "stopped" });
    child?.abandon();
    await closing;
    expect(finalizationFailures).toEqual([{ credentialReleaseFailed: true }]);
  });

  test("with Cursor-first routing on, a child the person's proxy will run keeps its provider", async () => {
    const saved = { provider: process.env.CURSOR_PROVIDER_ENABLED, routing: process.env.CURSOR_ROUTING_ENABLED };
    process.env.CURSOR_PROVIDER_ENABLED = "true";
    process.env.CURSOR_ROUTING_ENABLED = "true";
    try {
      const withProxy = harness(true);
      await expect(
        withProxy.hooks.resolveAgentCallExecutionRoute({ requestedProvider: "codex", requestedModel: "gpt-6-astra" }),
      ).resolves.toMatchObject({ effectiveProvider: "codex", reason: "personal_subscription" });
      expect(withProxy.hasChildProxy).toHaveBeenCalledTimes(1);

      const withoutProxy = harness(false);
      const route = await withoutProxy.hooks.resolveAgentCallExecutionRoute({
        requestedProvider: "codex",
        requestedModel: "gpt-6-astra",
      });
      expect(route.reason).not.toBe("personal_subscription");

      // A child that already named its provider needs no lookup.
      const named = harness(true);
      await named.hooks.resolveAgentCallExecutionRoute({
        requestedProvider: "codex",
        requestedModel: "gpt-6-astra",
        exactProvider: true,
      });
      expect(named.hasChildProxy).not.toHaveBeenCalled();
    } finally {
      if (saved.provider === undefined) delete process.env.CURSOR_PROVIDER_ENABLED;
      else process.env.CURSOR_PROVIDER_ENABLED = saved.provider;
      if (saved.routing === undefined) delete process.env.CURSOR_ROUTING_ENABLED;
      else process.env.CURSOR_ROUTING_ENABLED = saved.routing;
    }
  });
});
