import { describe, expect, jest, spyOn, test } from "bun:test";
import { flushMicrotasks } from "@/__tests__/helpers.ts";
import { ProviderSubscriptionErrorCode } from "@/integrations/provider-subscription-contract.ts";
import type { ProviderAuthSelectionRow } from "@/integrations/provider-subscription-store.ts";
import { PROJECT_VM_SESSION_CEILING_MS } from "@/sandbox/timeout-deadline.ts";
import { ProviderSubscriptionTurnError } from "../errors.ts";
import { createProviderAuthRuntime, PROVIDER_AUTH_MATERIALIZATION_PREPARE_TIMEOUT_MS } from "../runtime.ts";

const ACCOUNT_ID = "10000000-0000-4000-8000-000000000001";
const ACTOR_ID = "20000000-0000-4000-8000-000000000002";
const AUTH_EPOCH = "30000000-0000-4000-8000-000000000003";
const SESSION_ID = "40000000-0000-4000-8000-000000000004";
const TASK_ID = "70000000-0000-4000-8000-000000000007";

const AUTH_JSON = {
  auth_mode: "chatgpt" as const,
  OPENAI_API_KEY: null,
  tokens: {
    id_token: "header.payload.signature",
    access_token: "access-token-long-enough",
    refresh_token: "refresh-token-long-enough",
    account_id: "provider-account",
  },
  last_refresh: "2026-08-28T12:00:00Z",
};

function selection(provider: "claude" | "codex"): ProviderAuthSelectionRow {
  return {
    id: "50000000-0000-4000-8000-000000000005",
    agent_session_id: SESSION_ID,
    message_id: "60000000-0000-4000-8000-000000000006",
    provider,
    auth_source: "user_subscription",
    selection_reason: null,
    actor_user_id_snapshot: ACTOR_ID,
    account_id_snapshot: ACCOUNT_ID,
    account_label_snapshot: "Work",
    auth_epoch_snapshot: AUTH_EPOCH,
    funding_source: "personal_subscription",
    created_at: "2026-08-28T12:00:00Z",
  };
}

const notCustomProxy = async () => {
  throw new Error("subscription turns must not prepare a custom proxy credential");
};

function claudeMustNotLock() {
  return {
    acquire: async () => {
      throw new Error("Claude turns must not acquire the Codex account lock");
    },
  };
}

/** Codex holds the account lock and releases it last; Claude never takes it. */
function accountLockFor(provider: "claude" | "codex", order: string[]) {
  if (provider === "claude") return claudeMustNotLock();
  return {
    acquire: async () => ({
      ownerToken: "owner",
      confirmLeftoversGone: () => undefined,
      transferToRetiredRuntime: async (serverId: string) => void order.push(`lock-retire:${serverId}`),
      release: async () => void order.push("lock-release"),
    }),
  };
}

function subscriptionCredential(provider: "claude" | "codex") {
  return provider === "claude"
    ? { bundle_version: 1 as const, provider: "claude" as const, setup_token: "synthetic-token" }
    : { bundle_version: 1 as const, provider: "codex" as const, auth_json: AUTH_JSON };
}

const lockReleaseFor = (provider: "claude" | "codex") => (provider === "codex" ? ["lock-release"] : []);

function vercelProcessBoundary(onCreate?: () => void) {
  const receipt = Object.freeze({ state: "empty" as const });
  const generation = {
    runCommandDetached: async () => {
      throw new Error("not used");
    },
    drain: async () => receipt,
    accepts: (candidate: unknown) => candidate === receipt,
  };
  return {
    generation,
    receipt,
    sandbox: {
      createProviderProcessGeneration: async () => {
        onCreate?.();
        return generation;
      },
    },
  };
}

describe("provider auth runtime finalization", () => {
  test("an unsupported materialization runtime fails before the account lock or store", async () => {
    const selected = selection("codex");
    const acquire = jest.fn(async () => {
      throw new Error("must not acquire");
    });
    const prepareMaterializationCredential = jest.fn(async () => {
      throw new Error("must not prepare");
    });
    const runtime = createProviderAuthRuntime({
      selectionResolver: {
        isPersonalSelectionStillEligible: async () => true,
      } as never,
      codexLock: { acquire },
      runtimeStore: {
        prepareCustomProxyCredential: notCustomProxy,
        prepareMaterializationCredential,
      } as never,
      materializer: {} as never,
    });

    const error = await runtime
      .materialize({
        selection: selected,
        model: "gpt-5.3-codex",
        taskId: TASK_ID,
        sessionId: SESSION_ID,
        runtimeKind: "kubernetes" as never,
        warmLeaseOwned: false,
        cwd: "/workspace",
        sandbox: null,
        abortController: new AbortController(),
      })
      .catch((caught) => caught);

    expect(error).toBeInstanceOf(ProviderSubscriptionTurnError);
    expect(error.code).toBe(ProviderSubscriptionErrorCode.MaterializeFailed);
    expect(acquire).not.toHaveBeenCalled();
    expect(prepareMaterializationCredential).not.toHaveBeenCalled();
  });

  test("captures Codex refresh and persists the real outcome before releasing credential and lock leases", async () => {
    const order: string[] = [];
    const selected = selection("codex");
    const boundary = vercelProcessBoundary(() => order.push("generation-reconcile"));
    const runtime = createProviderAuthRuntime({
      selectionResolver: {
        resolve: async () => ({ selection: selected, resetProviderContinuity: false }),
        isPersonalSelectionStillEligible: async () => {
          order.push("eligible");
          return true;
        },
      } as never,
      codexLock: {
        acquire: async () => {
          order.push("lock");
          return {
            ownerToken: "owner",
            confirmLeftoversGone: () => undefined,
            release: async () => void order.push("lock-release"),
          };
        },
      },
      runtimeStore: {
        prepareCustomProxyCredential: notCustomProxy,
        prepareMaterializationCredential: async ({ generation }) => {
          order.push("prepare");
          return {
            selectionId: selected.id,
            accountId: ACCOUNT_ID,
            actorUserId: ACTOR_ID,
            provider: "codex" as const,
            authEpoch: AUTH_EPOCH,
            credentialVersion: "7",
            materializationGeneration: generation,
            credential: { bundle_version: 1 as const, provider: "codex" as const, auth_json: AUTH_JSON },
          };
        },
        persistCodexRefresh: async () => {
          order.push("refresh-cas");
          return "updated" as const;
        },
        releaseMaterialization: async () => void order.push("authority-release"),
        recordFailure: async ({ code }) => {
          order.push(`failure:${code}`);
          return true;
        },
        recordSuccess: async () => {
          throw new Error("failure must not record success");
        },
      },
      materializer: {
        materialize: async () => {
          order.push("materialize");
          return {
            authHome: "/private/auth",
            adapterInput: {
              source: "user_subscription" as const,
              provider: "codex" as const,
              providerEnv: { CODEX_HOME: "/private/auth" },
              redactionValues: [],
            },
            readCodexRefresh: async () => {
              order.push("read-refresh");
              return { ...AUTH_JSON, last_refresh: "2026-08-28T12:01:00Z" };
            },
            release: async () => void order.push("credential-release"),
            releaseAfterProcessGenerationEmpty: async () => void order.push("credential-release"),
          };
        },
      } as never,
    });

    const active = await runtime.materialize({
      selection: selected,
      model: "gpt-5.3-codex",
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      runtimeKind: "vercel",
      warmLeaseOwned: true,
      cwd: "/runtime/task",
      sandbox: boundary.sandbox as never,
      abortController: new AbortController(),
    });
    expect(
      await runtime.finalize(active, {
        successful: false,
        errorCode: ProviderSubscriptionErrorCode.ProviderLimit,
        processCompletionReceipt: boundary.receipt,
      }),
    ).toEqual({});
    expect(order).toEqual([
      "eligible",
      "lock",
      "prepare",
      "generation-reconcile",
      "materialize",
      "read-refresh",
      "refresh-cas",
      "failure:provider_limit",
      "credential-release",
      "authority-release",
      "lock-release",
    ]);
  });

  test.each([
    ["a successful turn", { successful: true }, ["success"]],
    ["a crashed turn", { successful: false }, []],
  ] as const)("a Codex session file that cannot be read back after %s never marks the login expired", async (_label, outcome, expected) => {
    const writes: string[] = [];
    const selected = selection("codex");
    const boundary = vercelProcessBoundary();
    const runtime = createProviderAuthRuntime({
      selectionResolver: {
        resolve: async () => ({ selection: selected, resetProviderContinuity: false }),
        isPersonalSelectionStillEligible: async () => true,
      } as never,
      codexLock: {
        acquire: async () => ({
          ownerToken: "owner",
          confirmLeftoversGone: () => undefined,
          release: async () => undefined,
        }),
      },
      runtimeStore: {
        prepareCustomProxyCredential: notCustomProxy,
        prepareMaterializationCredential: async ({ generation }) => ({
          selectionId: selected.id,
          accountId: ACCOUNT_ID,
          actorUserId: ACTOR_ID,
          provider: "codex" as const,
          authEpoch: AUTH_EPOCH,
          credentialVersion: "7",
          materializationGeneration: generation,
          credential: subscriptionCredential("codex"),
        }),
        persistCodexRefresh: async () => {
          throw new Error("refresh must not be persisted when it was never read");
        },
        releaseMaterialization: async () => undefined,
        recordFailure: async ({ code }) => {
          writes.push(`failure:${code}`);
          return true;
        },
        recordSuccess: async () => void writes.push("success"),
      },
      materializer: {
        materialize: async () => ({
          authHome: "/private/auth",
          adapterInput: {
            source: "user_subscription" as const,
            provider: "codex" as const,
            providerEnv: { CODEX_HOME: "/private/auth" },
            redactionValues: [],
          },
          readCodexRefresh: async () => {
            throw new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.MaterializeFailed);
          },
          release: async () => undefined,
          releaseAfterProcessGenerationEmpty: async () => undefined,
        }),
      } as never,
    });
    const active = await runtime.materialize({
      selection: selected,
      model: "gpt-5.3-codex",
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      runtimeKind: "vercel",
      warmLeaseOwned: true,
      cwd: "/runtime/task",
      sandbox: boundary.sandbox as never,
      abortController: new AbortController(),
    });
    expect(await runtime.finalize(active, { ...outcome, processCompletionReceipt: boundary.receipt })).toEqual({});
    expect(writes).toEqual([...expected]);
  });

  test("Claude success persists only the epoch-fenced success and releases its per-turn leases", async () => {
    const order: string[] = [];
    const selected = selection("claude");
    const runtime = createProviderAuthRuntime({
      selectionResolver: {
        resolve: async () => ({ selection: selected, resetProviderContinuity: false }),
        isPersonalSelectionStillEligible: async () => true,
      } as never,
      codexLock: claudeMustNotLock(),
      runtimeStore: {
        prepareCustomProxyCredential: notCustomProxy,
        prepareMaterializationCredential: async ({ generation }) => ({
          selectionId: selected.id,
          accountId: ACCOUNT_ID,
          actorUserId: ACTOR_ID,
          provider: "claude" as const,
          authEpoch: AUTH_EPOCH,
          credentialVersion: "2",
          materializationGeneration: generation,
          credential: { bundle_version: 1 as const, provider: "claude" as const, setup_token: "synthetic-token" },
        }),
        persistCodexRefresh: async () => {
          throw new Error("Claude must not persist a Codex refresh");
        },
        releaseMaterialization: async () => void order.push("authority-release"),
        recordFailure: async () => false,
        recordSuccess: async ({ accountId, authEpoch }) => {
          expect({ accountId, authEpoch }).toEqual({ accountId: ACCOUNT_ID, authEpoch: AUTH_EPOCH });
          order.push("success");
        },
      },
      materializer: {
        materialize: async () => ({
          authHome: "/private/auth",
          adapterInput: {
            source: "user_subscription" as const,
            provider: "claude" as const,
            providerEnv: {},
            redactionValues: [],
          },
          readCodexRefresh: async () => {
            throw new Error("Claude must not read Codex refresh state");
          },
          release: async () => void order.push("credential-release"),
        }),
      } as never,
    });

    const active = await runtime.materialize({
      selection: selected,
      model: "claude-sonnet-5",
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      runtimeKind: "host",
      warmLeaseOwned: false,
      cwd: "/workspace",
      sandbox: null,
      abortController: new AbortController(),
    });
    expect(await runtime.finalize(active, { successful: true })).toEqual({});
    expect(order).toEqual(["success", "credential-release", "authority-release"]);
  });

  test("only a Claude subscription turn saves its reported usage for the account owner, best-effort", async () => {
    const windows = {
      primary: { used_percent: 23, window_duration_mins: 300, resets_at: 1_800_000_000 },
      secondary: null,
    };
    const writes: unknown[] = [];
    let failWrite = false;
    const runtimeFor = (provider: "claude" | "codex") => {
      const selected = selection(provider);
      return {
        selected,
        runtime: createProviderAuthRuntime({
          selectionResolver: {
            resolve: async () => ({ selection: selected, resetProviderContinuity: false }),
            isPersonalSelectionStillEligible: async () => true,
          } as never,
          codexLock: accountLockFor(provider, []),
          runtimeStore: {
            prepareCustomProxyCredential: notCustomProxy,
            prepareMaterializationCredential: async ({ generation }) => ({
              selectionId: selected.id,
              accountId: ACCOUNT_ID,
              actorUserId: ACTOR_ID,
              provider,
              authEpoch: AUTH_EPOCH,
              credentialVersion: "2",
              materializationGeneration: generation,
              credential: subscriptionCredential(provider),
            }),
            persistCodexRefresh: async () => "unchanged" as const,
            releaseMaterialization: async () => undefined,
            recordFailure: async () => true,
            recordSuccess: async () => undefined,
          },
          materializer: {
            materialize: async () => ({
              authHome: "/private/auth",
              adapterInput: { source: "user_subscription" as const, provider, providerEnv: {}, redactionValues: [] },
              readCodexRefresh: async () => null,
              release: async () => undefined,
            }),
          } as never,
          claudeUsageSnapshots: {
            record: async (input) => {
              if (failWrite) throw new Error("redis down");
              writes.push(input);
            },
          },
        }),
      };
    };
    const materialize = ({ runtime, selected }: ReturnType<typeof runtimeFor>) =>
      runtime.materialize({
        selection: selected,
        model: "model",
        taskId: TASK_ID,
        sessionId: SESSION_ID,
        runtimeKind: "host",
        warmLeaseOwned: false,
        cwd: "/workspace",
        sandbox: null,
        abortController: new AbortController(),
      });

    const claude = await materialize(runtimeFor("claude"));
    if (claude.providerAuth.source !== "user_subscription") throw new Error("expected a subscription turn");
    claude.providerAuth.recordUsageWindows?.(windows);
    await Promise.resolve();
    expect(writes).toEqual([{ userId: ACTOR_ID, accountId: ACCOUNT_ID, authEpoch: AUTH_EPOCH, windows }]);

    failWrite = true;
    expect(
      () => claude.providerAuth.source === "user_subscription" && claude.providerAuth.recordUsageWindows?.(windows),
    ).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const codex = await materialize(runtimeFor("codex"));
    expect(codex.providerAuth).not.toHaveProperty("recordUsageWindows");
  });

  test("two Claude turns sharing one account materialize concurrently", async () => {
    const selected = selection("claude");
    let entered = 0;
    let maxConcurrent = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const runtime = createProviderAuthRuntime({
      selectionResolver: {
        resolve: async () => ({ selection: selected, resetProviderContinuity: false }),
        isPersonalSelectionStillEligible: async () => true,
      } as never,
      codexLock: claudeMustNotLock(),
      runtimeStore: {
        prepareCustomProxyCredential: notCustomProxy,
        prepareMaterializationCredential: async ({ generation }) => ({
          selectionId: selected.id,
          accountId: ACCOUNT_ID,
          actorUserId: ACTOR_ID,
          provider: "claude" as const,
          authEpoch: AUTH_EPOCH,
          credentialVersion: "2",
          materializationGeneration: generation,
          credential: { bundle_version: 1 as const, provider: "claude" as const, setup_token: "synthetic-token" },
        }),
        persistCodexRefresh: async () => {
          throw new Error("Claude must not persist a Codex refresh");
        },
        releaseMaterialization: async () => undefined,
        recordFailure: async () => true,
        recordSuccess: async () => undefined,
      },
      materializer: {
        materialize: async () => {
          entered += 1;
          maxConcurrent = Math.max(maxConcurrent, entered);
          if (entered === 2) releaseBarrier();
          await barrier;
          entered -= 1;
          return {
            authHome: "/private/auth",
            adapterInput: {
              source: "user_subscription" as const,
              provider: "claude" as const,
              providerEnv: {},
              redactionValues: [],
            },
            readCodexRefresh: async () => null,
            release: async () => undefined,
          };
        },
      } as never,
    });

    const [first, second] = await Promise.all([
      runtime.materialize({
        selection: selected,
        model: "claude-sonnet-5",
        taskId: TASK_ID,
        sessionId: SESSION_ID,
        runtimeKind: "host",
        warmLeaseOwned: false,
        cwd: "/workspace/first",
        sandbox: null,
        abortController: new AbortController(),
      }),
      runtime.materialize({
        selection: selected,
        model: "claude-sonnet-5",
        taskId: TASK_ID,
        sessionId: "40000000-0000-4000-8000-000000000005",
        runtimeKind: "host",
        warmLeaseOwned: false,
        cwd: "/workspace/second",
        sandbox: null,
        abortController: new AbortController(),
      }),
    ]);

    expect(maxConcurrent).toBe(2);
    await Promise.all([runtime.finalize(first, { successful: true }), runtime.finalize(second, { successful: true })]);
  });

  test("a personal-auth turn arms no wall-clock abort and its runner authority lasts the session ceiling", async () => {
    const selected = selection("claude");
    const windows: number[] = [];
    const runtime = createProviderAuthRuntime({
      selectionResolver: {
        resolve: async () => ({ selection: selected, resetProviderContinuity: false }),
        isPersonalSelectionStillEligible: async () => true,
      } as never,
      codexLock: {
        acquire: async () => ({
          ownerToken: "owner",
          confirmLeftoversGone: () => undefined,
          release: async () => undefined,
        }),
      },
      runtimeStore: {
        prepareCustomProxyCredential: notCustomProxy,
        prepareMaterializationCredential: async ({ generation, startedAt, expiresAt }) => {
          windows.push(expiresAt.getTime() - startedAt.getTime());
          return {
            selectionId: selected.id,
            accountId: ACCOUNT_ID,
            actorUserId: ACTOR_ID,
            provider: "claude" as const,
            authEpoch: AUTH_EPOCH,
            credentialVersion: "2",
            materializationGeneration: generation,
            credential: { bundle_version: 1 as const, provider: "claude" as const, setup_token: "synthetic-token" },
          };
        },
        persistCodexRefresh: async () => {
          throw new Error("Claude must not persist a Codex refresh");
        },
        releaseMaterialization: async () => undefined,
        recordFailure: async () => false,
        recordSuccess: async () => undefined,
      },
      materializer: {
        materialize: async () => ({
          authHome: "/private/auth",
          adapterInput: { source: "user_subscription" as const, provider: "claude" as const, providerEnv: {} },
          readCodexRefresh: async () => null,
          release: async () => undefined,
        }),
      } as never,
    });
    const timer = spyOn(globalThis, "setTimeout");
    try {
      const abortController = new AbortController();
      const active = await runtime.materialize({
        selection: selected,
        model: "claude-sonnet-5",
        taskId: TASK_ID,
        sessionId: SESSION_ID,
        runtimeKind: "host",
        warmLeaseOwned: false,
        cwd: "/workspace",
        sandbox: null,
        abortController,
      });
      expect(timer.mock.calls.every((call) => (call[1] ?? 0) <= PROVIDER_AUTH_MATERIALIZATION_PREPARE_TIMEOUT_MS)).toBe(
        true,
      );
      expect(windows).toEqual([PROJECT_VM_SESSION_CEILING_MS + 60_000]);
      expect(abortController.signal.aborted).toBe(false);
      await runtime.finalize(active, { successful: true });
    } finally {
      timer.mockRestore();
    }
  });

  test("a finished personal-auth turn withdraws runner authority before a Studio-auth follow-up", async () => {
    const selected = selection("claude");
    let activeGeneration: string | null = null;
    const order: string[] = [];
    const runtime = createProviderAuthRuntime({
      selectionResolver: {
        resolve: async () => ({ selection: selected, resetProviderContinuity: false }),
        isPersonalSelectionStillEligible: async () => true,
      } as never,
      codexLock: claudeMustNotLock(),
      runtimeStore: {
        prepareCustomProxyCredential: notCustomProxy,
        prepareMaterializationCredential: async ({ generation }) => {
          activeGeneration = generation;
          return {
            selectionId: selected.id,
            accountId: ACCOUNT_ID,
            actorUserId: ACTOR_ID,
            provider: "claude" as const,
            authEpoch: AUTH_EPOCH,
            credentialVersion: "2",
            materializationGeneration: generation,
            credential: { bundle_version: 1 as const, provider: "claude" as const, setup_token: "synthetic-token" },
          };
        },
        persistCodexRefresh: async () => "unchanged" as const,
        releaseMaterialization: async ({ generation }) => {
          expect(activeGeneration).toBe(generation);
          activeGeneration = null;
          order.push("authority-release");
        },
        recordFailure: async () => true,
        recordSuccess: async () => undefined,
      },
      materializer: {
        materialize: async () => ({
          authHome: "/private/auth",
          adapterInput: {
            source: "user_subscription" as const,
            provider: "claude" as const,
            providerEnv: {},
            redactionValues: [],
          },
          readCodexRefresh: async () => null,
          release: async () => {
            expect(activeGeneration).not.toBeNull();
            order.push("credential-release");
          },
        }),
      } as never,
    });

    const personal = await runtime.materialize({
      selection: selected,
      model: "claude-sonnet-5",
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      runtimeKind: "digitalocean",
      warmLeaseOwned: false,
      runtimeServerId: "server-a",
      cwd: "/workspace",
      sandbox: null,
      abortController: new AbortController(),
    });
    expect(activeGeneration).not.toBeNull();

    await runtime.finalize(personal, { successful: true });
    const studio = await runtime.materialize({
      selection: null,
      model: "claude-sonnet-5",
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      runtimeKind: "digitalocean",
      warmLeaseOwned: false,
      runtimeServerId: "server-a",
      cwd: "/workspace",
      sandbox: null,
      abortController: new AbortController(),
    });

    expect(studio.source).toBe("studio");
    expect(activeGeneration).toBeNull();
    expect(order).toEqual(["credential-release", "authority-release"]);
  });

  test.each([
    "claude",
    "codex",
  ] as const)("%s retains durable authority until a failed credential release is contained", async (provider) => {
    const selected = selection(provider);
    const order: string[] = [];
    let credentialReleaseAttempts = 0;
    const runtime = createProviderAuthRuntime({
      selectionResolver: {
        resolve: async () => ({ selection: selected, resetProviderContinuity: false }),
        isPersonalSelectionStillEligible: async () => true,
      } as never,
      codexLock: accountLockFor(provider, order),
      runtimeStore: {
        prepareCustomProxyCredential: notCustomProxy,
        prepareMaterializationCredential: async ({ generation }) => ({
          selectionId: selected.id,
          accountId: ACCOUNT_ID,
          actorUserId: ACTOR_ID,
          provider,
          authEpoch: AUTH_EPOCH,
          credentialVersion: "2",
          materializationGeneration: generation,
          credential: subscriptionCredential(provider),
        }),
        persistCodexRefresh: async () => "unchanged" as const,
        releaseMaterialization: async () => void order.push("authority-release"),
        recordFailure: async () => true,
        recordSuccess: async () => undefined,
      },
      materializer: {
        materialize: async () => ({
          authHome: "/private/auth",
          adapterInput: {
            source: "user_subscription" as const,
            provider,
            providerEnv: {},
            redactionValues: [],
          },
          readCodexRefresh: async () => null,
          release: async () => {
            order.push("credential-release");
            credentialReleaseAttempts += 1;
            if (credentialReleaseAttempts === 1) throw new Error("remote root remained");
          },
        }),
      } as never,
    });

    const active = await runtime.materialize({
      selection: selected,
      model: provider === "claude" ? "claude-sonnet-5" : "gpt-5.3-codex",
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      runtimeKind: "digitalocean",
      warmLeaseOwned: false,
      runtimeServerId: "server-a",
      cwd: "/workspace",
      sandbox: {} as never,
      abortController: new AbortController(),
    });
    const finalization = await runtime.finalize(active, { successful: true });

    expect(finalization.credentialReleaseFailed).toBe(true);
    expect(order).toEqual(["credential-release"]);
    await finalization.releaseContainment?.({ retirementQueued: true, retirementServerId: "server-a" });
    expect(order).toEqual(["credential-release", ...(provider === "codex" ? ["lock-retire:server-a"] : [])]);
    await finalization.releaseContainment?.();
    expect(order).toEqual([
      "credential-release",
      ...(provider === "codex" ? ["lock-retire:server-a"] : []),
      "credential-release",
      "authority-release",
    ]);
  });

  test.each([
    "claude",
    "codex",
  ] as const)("%s attested Vercel generation emptiness precedes outcome and global authority release", async (provider) => {
    const selected = selection(provider);
    const order: string[] = [];
    const boundary = vercelProcessBoundary();
    const runtime = createProviderAuthRuntime({
      selectionResolver: {
        resolve: async () => ({ selection: selected, resetProviderContinuity: false }),
        isPersonalSelectionStillEligible: async () => true,
      } as never,
      codexLock: accountLockFor(provider, order),
      runtimeStore: {
        prepareCustomProxyCredential: notCustomProxy,
        prepareMaterializationCredential: async ({ generation }) => ({
          selectionId: selected.id,
          accountId: ACCOUNT_ID,
          actorUserId: ACTOR_ID,
          provider,
          authEpoch: AUTH_EPOCH,
          credentialVersion: "2",
          materializationGeneration: generation,
          credential: subscriptionCredential(provider),
        }),
        persistCodexRefresh: async () => "unchanged" as const,
        releaseMaterialization: async () => void order.push("authority-release"),
        recordFailure: async () => true,
        recordSuccess: async () => void order.push("success"),
      },
      materializer: {
        materialize: async () => ({
          authHome: "/private/auth",
          adapterInput: {
            source: "user_subscription" as const,
            provider,
            providerEnv: {},
            redactionValues: [],
          },
          readCodexRefresh: async () => null,
          release: async () => void order.push("credential-release"),
          releaseAfterProcessGenerationEmpty: async () => void order.push("credential-release"),
        }),
      } as never,
    });

    const active = await runtime.materialize({
      selection: selected,
      model: provider === "claude" ? "claude-sonnet-5" : "gpt-5.3-codex",
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      runtimeKind: "vercel",
      warmLeaseOwned: true,
      cwd: "/workspace",
      sandbox: boundary.sandbox as never,
      abortController: new AbortController(),
    });
    if (active.source !== "user_subscription") throw new Error("expected personal auth");
    const finalization = await runtime.finalize(active, {
      successful: true,
      processCompletionReceipt: boundary.receipt,
    });

    expect(finalization).toEqual({});
    expect(order).toEqual(["success", "credential-release", "authority-release", ...lockReleaseFor(provider)]);
  });

  test("missing or forged Vercel generation proof retains authority without reading refresh or writing outcome", async () => {
    const selected = selection("codex");
    const order: string[] = [];
    const boundary = vercelProcessBoundary();
    const runtime = createProviderAuthRuntime({
      selectionResolver: {
        resolve: async () => ({ selection: selected, resetProviderContinuity: false }),
        isPersonalSelectionStillEligible: async () => true,
      } as never,
      codexLock: {
        acquire: async () => ({
          ownerToken: "owner",
          confirmLeftoversGone: () => undefined,
          release: async () => void order.push("lock-release"),
        }),
      },
      runtimeStore: {
        prepareCustomProxyCredential: notCustomProxy,
        prepareMaterializationCredential: async ({ generation }) => ({
          selectionId: selected.id,
          accountId: ACCOUNT_ID,
          actorUserId: ACTOR_ID,
          provider: "codex" as const,
          authEpoch: AUTH_EPOCH,
          credentialVersion: "3",
          materializationGeneration: generation,
          credential: { bundle_version: 1 as const, provider: "codex" as const, auth_json: AUTH_JSON },
        }),
        persistCodexRefresh: async () => {
          order.push("refresh");
          return "updated" as const;
        },
        releaseMaterialization: async () => void order.push("authority-release"),
        recordFailure: async () => {
          order.push("failure");
          return true;
        },
        recordSuccess: async () => void order.push("success"),
      },
      materializer: {
        materialize: async () => ({
          authHome: "/private/auth",
          adapterInput: {
            source: "user_subscription" as const,
            provider: "codex" as const,
            providerEnv: {},
            redactionValues: [],
          },
          readCodexRefresh: async () => {
            order.push("read-refresh");
            return AUTH_JSON;
          },
          release: async () => void order.push("credential-release"),
          releaseAfterRuntimeDestroyed: async () => void order.push("credential-release"),
        }),
      } as never,
    });
    const active = await runtime.materialize({
      selection: selected,
      model: "gpt-5.4",
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      runtimeKind: "vercel",
      warmLeaseOwned: true,
      cwd: "/workspace",
      sandbox: boundary.sandbox as never,
      abortController: new AbortController(),
    });
    if (active.source !== "user_subscription") throw new Error("expected personal auth");
    const finalization = await runtime.finalize(active, {
      successful: true,
      processCompletionReceipt: { state: "empty" },
    });
    expect(finalization.credentialReleaseFailed).toBe(true);
    expect(order).toEqual([]);
    await expect(finalization.releaseContainment?.()).rejects.toThrow("not attested");
    expect(order).toEqual([]);
    await finalization.releaseContainment?.({ runtimeDestroyed: true });
    expect(order).toEqual(["credential-release", "authority-release", "lock-release"]);
  });

  test("retains materialization authority and the account lock after a partial Vercel setup failure", async () => {
    const selected = selection("codex");
    const order: string[] = [];
    const boundary = vercelProcessBoundary();
    const runtime = createProviderAuthRuntime({
      selectionResolver: {
        resolve: async () => ({ selection: selected, resetProviderContinuity: false }),
        isPersonalSelectionStillEligible: async () => true,
      } as never,
      codexLock: {
        acquire: async () => ({
          ownerToken: "owner",
          confirmLeftoversGone: () => undefined,
          release: async () => void order.push("lock-release"),
        }),
      },
      runtimeStore: {
        prepareCustomProxyCredential: notCustomProxy,
        prepareMaterializationCredential: async ({ generation }) => ({
          selectionId: selected.id,
          accountId: ACCOUNT_ID,
          actorUserId: ACTOR_ID,
          provider: "codex" as const,
          authEpoch: AUTH_EPOCH,
          credentialVersion: "3",
          materializationGeneration: generation,
          credential: { bundle_version: 1 as const, provider: "codex" as const, auth_json: AUTH_JSON },
        }),
        persistCodexRefresh: async () => "unchanged" as const,
        releaseMaterialization: async () => void order.push("authority-release"),
        recordFailure: async () => true,
        recordSuccess: async () => undefined,
      },
      materializer: {
        materialize: async () => {
          throw new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.MaterializeFailed, {
            releaseBlocked: true,
            retryCredentialRelease: async () => void order.push("credential-release-retry"),
          });
        },
      } as never,
    });

    let failure: ProviderSubscriptionTurnError | null = null;
    try {
      await runtime.materialize({
        selection: selected,
        model: "gpt-5.4",
        taskId: TASK_ID,
        sessionId: SESSION_ID,
        runtimeKind: "vercel",
        warmLeaseOwned: true,
        cwd: "/runtime/task",
        sandbox: boundary.sandbox as never,
        abortController: new AbortController(),
      });
    } catch (error) {
      failure = error as ProviderSubscriptionTurnError;
    }

    expect(failure?.releaseBlocked).toBe(true);
    expect(order).toEqual([]);
    await failure?.releaseContainment?.({ runtimeDestroyed: true });
    expect(order).toEqual(["authority-release", "lock-release"]);
  });

  test("retains Vercel authority until exact warm destruction when generation reconciliation fails", async () => {
    const selected = selection("codex");
    const events: string[] = [];
    let materializeCalls = 0;
    const runtime = createProviderAuthRuntime({
      selectionResolver: {
        resolve: async () => ({ selection: selected, resetProviderContinuity: false }),
        isPersonalSelectionStillEligible: async () => true,
      } as never,
      codexLock: {
        acquire: async () => ({
          ownerToken: "owner",
          confirmLeftoversGone: () => undefined,
          release: async () => void events.push("lock-release"),
        }),
      },
      runtimeStore: {
        prepareCustomProxyCredential: notCustomProxy,
        prepareMaterializationCredential: async ({ generation }) => ({
          selectionId: selected.id,
          accountId: ACCOUNT_ID,
          actorUserId: ACTOR_ID,
          provider: "codex" as const,
          authEpoch: AUTH_EPOCH,
          credentialVersion: "3",
          materializationGeneration: generation,
          credential: { bundle_version: 1 as const, provider: "codex" as const, auth_json: AUTH_JSON },
        }),
        persistCodexRefresh: async () => "unchanged" as const,
        releaseMaterialization: async () => void events.push("authority-release"),
        recordFailure: async () => true,
        recordSuccess: async () => undefined,
      },
      materializer: {
        materialize: async () => {
          materializeCalls += 1;
          throw new Error("credential materializer must not run");
        },
      } as never,
    });

    let failure: ProviderSubscriptionTurnError | null = null;
    try {
      await runtime.materialize({
        selection: selected,
        model: "gpt-5.4",
        taskId: TASK_ID,
        sessionId: SESSION_ID,
        runtimeKind: "vercel",
        warmLeaseOwned: true,
        cwd: "/runtime/task",
        sandbox: {
          createProviderProcessGeneration: async () => {
            throw new Error("transport lost during stale reconciliation");
          },
        } as never,
        abortController: new AbortController(),
      });
    } catch (error) {
      failure = error as ProviderSubscriptionTurnError;
    }

    expect(failure?.releaseBlocked).toBe(true);
    expect(materializeCalls).toBe(0);
    expect(events).toEqual([]);
    await expect(failure?.releaseContainment?.()).rejects.toThrow("requires exact runtime destruction");
    expect(events).toEqual([]);
    await failure?.releaseContainment?.({ runtimeDestroyed: true });
    expect(events).toEqual(["authority-release", "lock-release"]);
  });

  test("rejects personal Vercel auth without an owned warm lease before authority access", async () => {
    const selected = selection("claude");
    const events: string[] = [];
    const runtime = createProviderAuthRuntime({
      selectionResolver: {
        resolve: async () => ({ selection: selected, resetProviderContinuity: false }),
        isPersonalSelectionStillEligible: async () => {
          events.push("eligible");
          return true;
        },
      } as never,
      codexLock: {
        acquire: async () => {
          events.push("lock");
          return { ownerToken: "owner", confirmLeftoversGone: () => undefined, release: async () => {} };
        },
      },
      runtimeStore: {
        prepareCustomProxyCredential: notCustomProxy,
        prepareMaterializationCredential: async () => {
          events.push("prepare");
          throw new Error("must not prepare");
        },
      } as never,
      materializer: {
        materialize: async () => {
          events.push("materialize");
          throw new Error("must not materialize");
        },
      } as never,
    });

    await expect(
      runtime.materialize({
        selection: selected,
        model: "claude-sonnet-5",
        taskId: TASK_ID,
        sessionId: SESSION_ID,
        runtimeKind: "vercel",
        warmLeaseOwned: false,
        cwd: "/runtime/task",
        sandbox: {
          createProviderProcessGeneration: async () => {
            events.push("generation");
            throw new Error("must not reconcile");
          },
        } as never,
        abortController: new AbortController(),
      }),
    ).rejects.toMatchObject({ code: ProviderSubscriptionErrorCode.MaterializeFailed });
    expect(events).toEqual([]);
  });

  test("does not create a provider generation for Studio auth on Vercel", async () => {
    let generationCreates = 0;
    const runtime = createProviderAuthRuntime({
      selectionResolver: {
        resolve: async () => ({ selection: null, resetProviderContinuity: false }),
        isPersonalSelectionStillEligible: async () => {
          throw new Error("Studio auth has no personal selection");
        },
      } as never,
      codexLock: {
        acquire: async () => {
          throw new Error("Studio auth has no personal account lock");
        },
      },
      runtimeStore: {} as never,
      materializer: {} as never,
    });

    const active = await runtime.materialize({
      selection: null,
      model: "claude-sonnet-5",
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      runtimeKind: "vercel",
      warmLeaseOwned: false,
      cwd: "/workspace",
      sandbox: {
        createProviderProcessGeneration: async () => {
          generationCreates += 1;
          throw new Error("must not create");
        },
      } as never,
      abortController: new AbortController(),
    });

    expect(active).toEqual({ source: "studio", providerAuth: { source: "studio" } });
    expect(generationCreates).toBe(0);
  });
});

describe("custom proxy runtime", () => {
  const PROXY_TOKEN = "proxy-bearer-token-value";
  const BASE_URL = "https://proxy.example.com/gateway";
  const proxySelection = (): ProviderAuthSelectionRow => ({ ...selection("codex"), auth_source: "custom_proxy" });

  function proxyRuntime(options: {
    order: string[];
    prepare?: () => Promise<never>;
    restore?: () => Promise<void>;
    featureEnabled?: () => boolean;
    killSwitchPollMs?: number;
    lookup?: (hostname: string) => Promise<ReadonlyArray<{ address: string }>>;
    childSelection?: ProviderAuthSelectionRow | null;
  }) {
    const { order } = options;
    const leases: string[][] = [];
    const runtime = createProviderAuthRuntime({
      lookupProxyHost: async (hostname) => {
        order.push(`lookup:${hostname}`);
        return options.lookup ? options.lookup(hostname) : [{ address: "93.184.216.34" }];
      },
      selectionResolver: {
        isPersonalSelectionStillEligible: async () => true,
        isProviderFeatureEnabled: options.featureEnabled,
        resolveChildProxy: async () => {
          order.push("resolve-child");
          return options.childSelection ?? null;
        },
      } as never,
      codexLock: {
        acquire: async () => {
          throw new Error("proxy turns never take the Codex account lock");
        },
      },
      materializer: {
        materialize: async () => {
          throw new Error("proxy turns never materialize a credential");
        },
      } as never,
      runtimeStore: {
        prepareCustomProxyCredential:
          options.prepare ??
          (async ({ selectionId }) => {
            order.push("prepare");
            return {
              selectionId,
              accountId: ACCOUNT_ID,
              actorUserId: ACTOR_ID,
              provider: "codex" as const,
              authEpoch: AUTH_EPOCH,
              baseUrl: BASE_URL,
              token: PROXY_TOKEN,
            };
          }),
        prepareMaterializationCredential: notCustomProxy,
        persistCodexRefresh: notCustomProxy,
        releaseMaterialization: notCustomProxy,
        recordFailure: async ({ accountId, authEpoch, code }) => {
          expect({ accountId, authEpoch }).toEqual({ accountId: ACCOUNT_ID, authEpoch: AUTH_EPOCH });
          order.push(`failure:${code}`);
          return true;
        },
        recordSuccess: async ({ accountId, authEpoch }) => {
          expect({ accountId, authEpoch }).toEqual({ accountId: ACCOUNT_ID, authEpoch: AUTH_EPOCH });
          order.push("success");
        },
      },
      killSwitchPollMs: options.killSwitchPollMs,
    });
    const sandbox = {
      allowProviderEgress: async (domains: readonly string[]) => {
        leases.push([...domains]);
        order.push("lease");
        return {
          restore:
            options.restore ??
            (async () => {
              order.push("restore");
            }),
        };
      },
    };
    const materialize = (abortController = new AbortController()) =>
      runtime.materialize({
        selection: proxySelection(),
        model: "gpt-5.5",
        taskId: TASK_ID,
        sessionId: SESSION_ID,
        runtimeKind: "vercel",
        warmLeaseOwned: false,
        cwd: "/workspace",
        sandbox: sandbox as never,
        abortController,
      });
    const materializeChild = (abortController = new AbortController()) =>
      runtime.materializeChildProxy({
        messageId: "40000000-0000-4000-8000-000000000004",
        sessionId: SESSION_ID,
        taskId: TASK_ID,
        provider: "codex",
        model: "gpt-5.5",
        personalAuthEligible: true,
        managedCodexRoute: false,
        runtimeBackendKind: "vercel",
        sandbox: sandbox as never,
        abortController,
      });
    return { runtime, leases, materialize, materializeChild };
  }

  test("a sub-agent's own proxy takes the root turn's path: address check, egress lease, success", async () => {
    const order: string[] = [];
    const childSelection = proxySelection();
    const { runtime, leases, materializeChild } = proxyRuntime({ order, childSelection });

    const child = await materializeChild();
    expect(child?.selection).toBe(childSelection);
    expect(child?.active).toMatchObject({
      source: "custom_proxy",
      providerAuth: { source: "custom_proxy", baseUrl: BASE_URL, token: PROXY_TOKEN },
    });
    expect(leases).toEqual([["proxy.example.com"]]);
    if (!child) throw new Error("expected a child proxy");
    expect(await runtime.finalize(child.active, { successful: true, errorMessage: null })).toEqual({});
    expect(order).toEqual(["resolve-child", "prepare", "lookup:proxy.example.com", "lease", "restore", "success"]);
  });

  test("a sub-agent with no proxy of its own prepares nothing and stays on Studio", async () => {
    const order: string[] = [];
    const { leases, materializeChild } = proxyRuntime({ order, childSelection: null });

    expect(await materializeChild()).toBeNull();
    expect(order).toEqual(["resolve-child"]);
    expect(leases).toEqual([]);
  });

  test("leases egress to exactly the proxy host, hands the token to the adapter, and records success", async () => {
    const order: string[] = [];
    const { runtime, leases, materialize } = proxyRuntime({ order });

    const active = await materialize();
    expect(active).toMatchObject({
      source: "custom_proxy",
      provider: "codex",
      accountId: ACCOUNT_ID,
      authEpoch: AUTH_EPOCH,
      providerAuth: {
        source: "custom_proxy",
        provider: "codex",
        baseUrl: BASE_URL,
        token: PROXY_TOKEN,
        redactionValues: [PROXY_TOKEN],
      },
    });
    expect(leases).toEqual([["proxy.example.com"]]);
    expect(await runtime.finalize(active, { successful: true })).toEqual({});
    expect(order).toEqual(["prepare", "lookup:proxy.example.com", "lease", "restore", "success"]);
  });

  test("a failed turn records the classified failure after restoring the lease", async () => {
    const order: string[] = [];
    const { runtime, materialize } = proxyRuntime({ order });
    const active = await materialize();
    expect(await runtime.finalize(active, { successful: false, errorMessage: "429 too many requests" })).toEqual({});
    expect(order).toEqual(["prepare", "lookup:proxy.example.com", "lease", "restore", "failure:provider_limit"]);
  });

  test("a proxy refusal reported only as the structured Claude member writes no account failure", async () => {
    const order: string[] = [];
    const { runtime, materialize } = proxyRuntime({ order });
    const active = await materialize();
    expect(await runtime.finalize(active, { successful: false, errorMessage: "authentication_failed" })).toEqual({});
    expect(order).toEqual(["prepare", "lookup:proxy.example.com", "lease", "restore"]);
  });

  test("a lease that cannot be restored is reported without hiding the outcome write", async () => {
    const order: string[] = [];
    const { runtime, materialize } = proxyRuntime({
      order,
      restore: async () => {
        throw new Error("restore failed");
      },
    });
    const active = await materialize();
    expect(await runtime.finalize(active, { successful: true })).toEqual({ credentialReleaseFailed: true });
    expect(order).toEqual(["prepare", "lookup:proxy.example.com", "lease", "success"]);
  });

  test("a prepare failure records the typed code before any lease exists and rethrows it", async () => {
    const order: string[] = [];
    const { leases, materialize } = proxyRuntime({
      order,
      prepare: async () => {
        throw new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.DecryptFailed);
      },
    });
    const failure = await materialize().catch((error) => error);
    expect(failure).toBeInstanceOf(ProviderSubscriptionTurnError);
    expect((failure as ProviderSubscriptionTurnError).code).toBe(ProviderSubscriptionErrorCode.DecryptFailed);
    expect(leases).toEqual([]);
    expect(order).toEqual(["failure:decrypt_failed"]);
  });

  test("an unexpected prepare error becomes materialize_failed", async () => {
    const order: string[] = [];
    const { materialize } = proxyRuntime({
      order,
      prepare: async () => {
        throw new Error("database unavailable");
      },
    });
    const failure = await materialize().catch((error) => error);
    expect((failure as ProviderSubscriptionTurnError).code).toBe(ProviderSubscriptionErrorCode.MaterializeFailed);
    expect(order).toEqual(["failure:materialize_failed"]);
  });

  test("the kill switch aborts the turn when the provider flag flips", async () => {
    const order: string[] = [];
    let enabled = true;
    const { runtime, materialize } = proxyRuntime({ order, featureEnabled: () => enabled, killSwitchPollMs: 1_000 });
    const abortController = new AbortController();
    // Read the reason as the abort happens: under Bun 1.3.9 (CI's pin until 1.3.11) an AbortSignal does not keep
    // its reason alive, so a garbage collection before a later read returns undefined.
    let reason: unknown;
    abortController.signal.addEventListener("abort", () => {
      reason = abortController.signal.reason;
    });
    jest.useFakeTimers();
    try {
      const active = await materialize(abortController);
      enabled = false;
      jest.advanceTimersByTime(1_000);
      await flushMicrotasks();
      expect(abortController.signal.aborted).toBeTrue();
      expect(reason).toBeInstanceOf(ProviderSubscriptionTurnError);
      expect((reason as ProviderSubscriptionTurnError).code).toBe(ProviderSubscriptionErrorCode.ProviderDisabled);
      await runtime.finalize(active, { successful: false, errorCode: ProviderSubscriptionErrorCode.ProviderDisabled });
    } finally {
      jest.useRealTimers();
    }
    expect(order).toEqual(["prepare", "lookup:proxy.example.com", "lease", "restore", "failure:provider_disabled"]);
  });
});

describe("custom proxy per-turn address policy", () => {
  const BASE_URL = "https://proxy.example.com/gateway";
  const proxySelection = (): ProviderAuthSelectionRow => ({ ...selection("codex"), auth_source: "custom_proxy" });

  function runtimeWithLookup(answers: ReadonlyArray<ReadonlyArray<{ address: string }>>) {
    const order: string[] = [];
    const leases: string[][] = [];
    const failures: string[] = [];
    let call = 0;
    const runtime = createProviderAuthRuntime({
      lookupProxyHost: async (hostname) => {
        order.push(`lookup:${hostname}`);
        const answer = answers[Math.min(call, answers.length - 1)] ?? [];
        call += 1;
        return answer;
      },
      selectionResolver: { isPersonalSelectionStillEligible: async () => true } as never,
      codexLock: {
        acquire: async () => {
          throw new Error("unused");
        },
      },
      materializer: {
        materialize: async () => {
          throw new Error("unused");
        },
      } as never,
      runtimeStore: {
        prepareCustomProxyCredential: async ({ selectionId }) => ({
          selectionId,
          accountId: ACCOUNT_ID,
          actorUserId: ACTOR_ID,
          provider: "codex" as const,
          authEpoch: AUTH_EPOCH,
          baseUrl: BASE_URL,
          token: "proxy-bearer-token-value",
        }),
        prepareMaterializationCredential: async () => {
          throw new Error("unused");
        },
        persistCodexRefresh: async () => "unchanged" as const,
        releaseMaterialization: async () => undefined,
        recordFailure: async ({ code }) => {
          failures.push(code);
          return true;
        },
        recordSuccess: async () => undefined,
      },
    });
    const sandbox = {
      allowProviderEgress: async (domains: readonly string[]) => {
        leases.push([...domains]);
        return { restore: async () => void order.push("restore") };
      },
    } as never;
    const materialize = () =>
      runtime.materialize({
        selection: proxySelection(),
        model: "gpt-5.6-terra",
        taskId: "task",
        sessionId: SESSION_ID,
        runtimeKind: "host",
        cwd: "/tmp/w",
        sandbox,
        warmLeaseOwned: false,
        abortController: new AbortController(),
      });
    return { order, leases, failures, materialize };
  }

  test("re-resolves the proxy host on every turn and refuses a name rebound to a private address", async () => {
    const first = runtimeWithLookup([[{ address: "93.184.216.34" }]]);
    const active = await first.materialize();
    expect(active.source).toBe("custom_proxy");
    expect(first.order).toEqual(["lookup:proxy.example.com"]);
    expect(first.leases).toEqual([["proxy.example.com"]]);

    const rebound = runtimeWithLookup([[{ address: "10.0.0.5" }]]);
    await expect(rebound.materialize()).rejects.toMatchObject({ code: "proxy_url_invalid" });
    expect(rebound.leases).toEqual([]);
    expect(rebound.failures).toEqual(["proxy_url_invalid"]);

    const metadata = runtimeWithLookup([[{ address: "93.184.216.34" }, { address: "169.254.169.254" }]]);
    await expect(metadata.materialize()).rejects.toMatchObject({ code: "proxy_url_invalid" });
    expect(metadata.leases).toEqual([]);
  });

  test("a name that no longer resolves refuses the turn instead of falling back", async () => {
    const gone = runtimeWithLookup([[]]);
    await expect(gone.materialize()).rejects.toMatchObject({ code: "proxy_url_invalid" });
    expect(gone.failures).toEqual(["proxy_url_invalid"]);
  });
});
