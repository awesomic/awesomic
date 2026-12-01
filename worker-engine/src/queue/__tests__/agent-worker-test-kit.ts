/**
 * Shared fakes for `createAgentWorker` unit suites: the queue, session store,
 * event bus, unit pool and default worker wiring. The focused agent-worker
 * suites import them from here so each turn-level contract can run in CI.
 */

import { afterAll, afterEach } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatEventBus, ChatEventCallback } from "../../agent/chat-event-bus.ts";
import { RUNTIME_CAPABILITY_PROMPT_DIGEST_OPTION } from "../../agent/runtime-capabilities.ts";
import type {
  TerminalBundleSettlementInput,
  TerminalBundleSettlementReceipt,
  TerminalMessageInput,
  TerminalMessagePersistence,
} from "../../agent/session.ts";
import {
  type AgentSession,
  type AgentSessionStore,
  PROVIDER_SESSION_CORE_OPTION,
  type ProviderSessionCore,
} from "../../agent/session.ts";
import {
  type AgentSessionClaimFence,
  type AgentSessionStartFence,
  claimNonceFromOptions,
  stopGenerationFromOptions,
} from "../../agent/session-finalize.ts";
import type { TurnTimingMetadata } from "../../agent/turn-timing.ts";
import {
  serializeWorkspaceSettlementReceipt,
  type WorkspaceSettlementReceipt,
} from "../../agent/workspace-settlement-receipt.ts";
import type { ActiveProjectAttachment, RuntimeServerRow } from "../../runtime/runtime-server-store.ts";
import type { CapabilitiesSeedResult } from "../../sandbox/capabilities-seed.ts";
import type { ProjectVmLeases } from "../../sandbox/project-vm-lease.ts";
import type { SandboxWarmLeaseManager } from "../../sandbox/warm-lease.ts";
import type { AgentEventEnvelope, AgentSessionStatus } from "../../shared/types/events.ts";
import {
  AGENT_TURN_JOB_TYPE,
  type AgentTurnJobPayload,
  type AgentWorkerDeps,
  createAgentWorker as createAgentWorkerImpl,
} from "../agent-worker.ts";
import type { QueueDeferOptions, QueueDequeueOptions } from "../queue-manager.ts";
import type { ClaimedQueueJob, QueueJob } from "../types.ts";

export const SESSION_ID = "00000000-0000-4000-8000-0000000000aa";

export const TASK_ID = "00000000-0000-4000-8000-0000000000bb";

export const MESSAGE_ID = "00000000-0000-4000-8000-0000000000cc";

export const TEAM_ID = "00000000-0000-4000-8000-0000000000dd";

export const PROJECT_ID = "00000000-0000-4000-8000-0000000000ee";

export const USER_ID = "00000000-0000-4000-8000-0000000000ff";

export const SKILL_ID = "00000000-0000-4000-8000-000000000011";

export const DEFERRED_TEST_DRAIN_TIMEOUT_MS = 2000;

let privateWorkspaceRoot: string | undefined;

/** Keep every shared agent-worker fixture under one runner-owned temporary root. */
export function agentWorkerArtifactsRoot(): string {
  privateWorkspaceRoot ??= mkdtempSync(join(tmpdir(), "agent-worker-artifacts-"));
  return join(privateWorkspaceRoot, "artifacts");
}

function removePrivateWorkspaceRoot(): void {
  if (privateWorkspaceRoot === undefined) return;
  rmSync(privateWorkspaceRoot, { recursive: true, force: true });
  // The next file mints its own root instead of re-creating this name in a shared /tmp.
  privateWorkspaceRoot = undefined;
}

process.once("exit", removePrivateWorkspaceRoot);

type TestAgentWorker = ReturnType<typeof createAgentWorkerImpl>;

const trackedWorkers = new Map<TestAgentWorker, string>();
let nextTrackedWorkerId = 1;

async function stopWorkerBeforeTimeout(worker: TestAgentWorker, workerName: string): Promise<void> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const stopDeadlineMs = DEFERRED_TEST_DRAIN_TIMEOUT_MS + 1_000;
  const stopPromise = worker.stop({ drainTimeoutMs: DEFERRED_TEST_DRAIN_TIMEOUT_MS });
  void stopPromise.catch(() => undefined);
  try {
    await Promise.race([
      stopPromise,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error(`${workerName} did not stop within ${stopDeadlineMs}ms`)),
          stopDeadlineMs,
        );
      }),
    ]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

/** Stop workers a failed test left behind so one failure cannot hang the Bun process. */
export async function stopLeakedWorkers(): Promise<void> {
  const leakedWorkers = [...trackedWorkers.entries()];
  trackedWorkers.clear();

  const failures = (
    await Promise.all(
      leakedWorkers.map(async ([worker, workerName]) => {
        try {
          await stopWorkerBeforeTimeout(worker, workerName);
          return null;
        } catch (error) {
          return `${workerName}: ${error instanceof Error ? error.message : String(error)}`;
        }
      }),
    )
  ).filter((failure): failure is string => failure !== null);

  if (failures.length > 0) {
    throw new Error(`Failed to stop leaked agent workers:\n${failures.map((failure) => `- ${failure}`).join("\n")}`);
  }
}

/** Register the shared worker cleanup in each Bun test file that imports this kit. */
export function installAgentWorkerTestHooks(): void {
  afterEach(stopLeakedWorkers);
  afterAll(removePrivateWorkspaceRoot);
}

export const unusedSandboxReplacement: SandboxWarmLeaseManager["replaceVanished"] = async () => {
  throw new Error("sandbox replacement is not used by this test");
};

/**
 * Project-mode Vercel chats check out through the project's shared VM lease.
 * These tests pin agent-worker behavior against one fake lease contract, so
 * the shared lease here hands the turn that same fake manager.
 */
export function projectVmLeasesFor(manager: SandboxWarmLeaseManager): ProjectVmLeases {
  return {
    attach: (input: Parameters<ProjectVmLeases["attach"]>[0]) =>
      manager.checkout({
        ...input,
        acquire: async () => {
          throw new Error("project VM test leases never acquire");
        },
      }),
    managerFor: () => manager,
    shutdown: async () => {},
  } as unknown as ProjectVmLeases;
}

export function completeCapabilitiesSeedResult(
  overrides: Partial<CapabilitiesSeedResult> = {},
): CapabilitiesSeedResult {
  return {
    seeded: false,
    count: 0,
    bytes: 0,
    skipped: {},
    staticCapabilitiesComplete: true,
    savedSkillCatalogDelivered: true,
    savedSkillCatalogFileCount: 1,
    ...overrides,
  };
}

export type QuarantineContractRecord = {
  attempts: number;
  destroyModes: Array<boolean | undefined>;
  markerFailures: number;
  destroyCallbacks?: boolean[];
};

export function contractEnforcingQuarantine(
  record: QuarantineContractRecord,
  options: {
    destroyed?: boolean;
    afterMarked?: () => void | Promise<void>;
    onMarkerFailure?: (error: unknown) => void | Promise<void>;
  } = {},
): SandboxWarmLeaseManager["quarantine"] {
  return async (_checkout, optionsValue = {}) => {
    record.attempts += 1;
    const quarantineOptions = typeof optionsValue === "function" ? { onDestroyed: optionsValue } : optionsValue;
    if (!quarantineOptions.markQuarantined) {
      throw new Error("Durable quarantine marker callback is required");
    }
    try {
      await quarantineOptions.markQuarantined();
    } catch (error) {
      record.markerFailures += 1;
      await options.onMarkerFailure?.(error);
      return { destroyed: options.destroyed ?? true };
    }
    record.destroyModes.push(quarantineOptions.destroyImmediately);
    record.destroyCallbacks?.push(typeof quarantineOptions.onDestroyed === "function");
    await options.afterMarked?.();
    return { destroyed: options.destroyed ?? true };
  };
}

export const testRuntimeTurnLockPool: NonNullable<AgentWorkerDeps["runtimeTurnLockPool"]> = {
  async connect() {
    return {
      async query(sql: string) {
        return sql.includes("pg_try_advisory_lock") ? { rows: [{ acquired: true }] } : { rows: [{ unlocked: true }] };
      },
      release() {},
    } as never;
  },
};

const emptyWorkspaceSeed: NonNullable<AgentWorkerDeps["seedWorkspace"]> = async (_pool, options) => ({
  cwdPath: join(options.artifactsRoot ?? agentWorkerArtifactsRoot(), options.taskId),
  seededFiles: [],
  provenance: [],
});

const permissiveSessionBudgetGuard: NonNullable<AgentWorkerDeps["sessionBudgetGuard"]> = {
  async getState() {
    return { spentUsd: 0, budgetUsd: 10, remainingUsd: 10, paused: false };
  },
  async bump() {
    return { spentUsd: 0, budgetUsd: 20, remainingUsd: 20, paused: false };
  },
  async claimEstimatedSpendOccurrence() {
    return true;
  },
  async recordEstimatedSpend() {
    return { spentUsd: 0, budgetUsd: 10, remainingUsd: 10, paused: false };
  },
};

/** Plain unit workers run on the host runtime without a database; replay-fence tests pass their own. */
export const permissiveRuntimeServerReplayFence: NonNullable<AgentWorkerDeps["runtimeServerReplayFence"]> = {
  async refuseReplay() {},
  async recordProviderRun() {},
  async retractProviderRun() {},
};

export function completedWorkspaceBridge() {
  return {
    completion: "completed" as const,
    count: 0,
    bytes: 0,
    deleted: 0,
    changedPaths: [],
    deletedPaths: [],
    skipped: {},
    failedPaths: [],
  };
}

export function emptyWorkspaceSync() {
  return {
    projectId: null,
    synced: 0,
    syncedPaths: [],
    confirmedPaths: [],
    deletedPaths: [],
    deletedFolderPaths: [],
    createdFolderPaths: [],
    skipped: {},
  };
}

export function fakeSettlementReceiptQueries() {
  let state = "settlement_pending";
  let receipt: unknown = null;
  let publicReceipt: unknown = null;
  return {
    seedReceipt(value: unknown) {
      receipt = JSON.parse(serializeWorkspaceSettlementReceipt(value as WorkspaceSettlementReceipt));
    },
    readReceipt() {
      return receipt;
    },
    readState() {
      return state;
    },
    setState(value: string) {
      state = value;
    },
    async query(sql: string, params: readonly unknown[] = []) {
      if (sql.includes("SELECT state, receipt") && sql.includes("FROM agent_turn_settlements")) {
        return { rowCount: 1, rows: [{ state, receipt, public_receipt: publicReceipt }] };
      }
      if (sql.includes("UPDATE agent_turn_settlements") && sql.includes("RETURNING receipt, public_receipt")) {
        receipt = JSON.parse(String(params[2]));
        publicReceipt = JSON.parse(String(params[4]));
        return { rowCount: 1, rows: [{ receipt, public_receipt: publicReceipt }] };
      }
      if (sql.includes("WITH candidate AS") && sql.includes("UPDATE agent_turn_settlements AS settlement")) {
        state = String(params[2]);
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes("SELECT state, reply_message_id, resume_attempts")) {
        return { rowCount: 1, rows: [{ state, reply_message_id: MESSAGE_ID, resume_attempts: 0, receipt }] };
      }
      return null;
    },
  };
}

export const unavailableSavedSkillCatalogMaterializer: NonNullable<
  AgentWorkerDeps["availableSavedSkillCatalogMaterializer"]
> = async () => ({ status: "unavailable", entryCount: 0, truncated: false });

/** Unit workers own every job they claim unless a test passes its own lock. */
export const alwaysHeldJobOwnership: AgentWorkerDeps["jobOwnership"] = {
  hold: async () => true,
  release: async () => {},
};

export type UnitAgentWorkerDeps = Omit<AgentWorkerDeps, "jobOwnership"> &
  Partial<Pick<AgentWorkerDeps, "jobOwnership">>;

export function createAgentWorker(deps: UnitAgentWorkerDeps) {
  const runtimeFlagOverride = hostRuntimeOverrideForPlainUnitWorker(deps);

  const pool = connectableUnitPool(deps.pool);

  const worker = createAgentWorkerImpl({
    seedWorkspace: emptyWorkspaceSeed,
    resolveChatContext: async () => null,
    sessionBudgetGuard: permissiveSessionBudgetGuard,
    runtimeServerReplayFence: permissiveRuntimeServerReplayFence,
    runtimeTurnLockPool: testRuntimeTurnLockPool,
    loadSettlement: async () => null,
    // Production never treats a missing/null settlement callback as durable
    // workspace proof. Most unit workers intentionally omit the real DB/files
    // projection, so give that test-only wiring an explicit successful receipt
    // instead of weakening the production fail-closed boundary.
    pullWorkspace: async () => completedWorkspaceBridge(),
    onSuccessfulTurn: async () => ({ workspaceSync: emptyWorkspaceSync() }),
    onFailedTurnWorkspaceWrites: async () => emptyWorkspaceSync(),
    availableSavedSkillCatalogMaterializer: unavailableSavedSkillCatalogMaterializer,
    jobOwnership: alwaysHeldJobOwnership,
    ...runtimeFlagOverride,
    ...deps,
    pool,
  });
  const workerName = `agent worker #${nextTrackedWorkerId++}`;
  const stop = worker.stop.bind(worker);
  worker.stop = async (options) => {
    await stop(options);
    trackedWorkers.delete(worker);
  };
  trackedWorkers.set(worker, workerName);
  return worker;
}

export function connectableUnitPool(pool: AgentWorkerDeps["pool"]): AgentWorkerDeps["pool"] {
  if (!pool || typeof pool.query !== "function") return pool;

  const query = async (sql: string, params?: unknown[]) => {
    if (sql.startsWith("SELECT provider_options, provider_session_id FROM agent_sessions")) {
      return { rows: [{ provider_options: {}, provider_session_id: null }] };
    }
    if (sql.includes("AS group_codex_route")) return { rows: [{ codex_route: "standard", group_codex_route: null }] };
    if (sql.includes("turn_payer_team_id(")) {
      // A test pool that names the paying team answers; any other finds no row, so the chat's own
      // team pays. A row naming no team means "nobody's" (a team-less admin, #4593), not "the chat's".
      const named = await Promise.resolve(pool.query(sql, params)).catch(() => null);
      return named?.rows?.[0]?.team_id ? named : { rows: [] };
    }
    if (sql.startsWith("UPDATE agent_sessions") && params?.[2] === "managed_codex_route") {
      return { rows: [{ id: params[0] }], rowCount: 1 };
    }
    if (sql.includes("prompt manual skill projection task")) return { rows: [{ project_id: null }] };
    if (sql.includes("LEFT JOIN task_chat_contexts")) {
      return { rows: [{ project_id: null, slug: null, initialized_at: null }] };
    }
    if (sql.includes("load task prompt manual skill projection state")) {
      return { rows: [{ provider_options: {} }] };
    }
    if (sql.includes("bound non-prompt manual skill namespaces")) return { rows: [] };
    if (sql.includes("jsonb_set") && sql.includes("provider_options")) return { rows: [], rowCount: 1 };
    return pool.query(sql, params);
  };
  const originalConnect = typeof pool.connect === "function" ? pool.connect.bind(pool) : null;

  return {
    ...pool,
    query,
    async connect() {
      const connected = originalConnect ? await originalConnect() : null;
      const client = connected ?? { query, release() {} };
      const clientQuery = client.query.bind(client);
      return {
        ...client,
        async query(sql: string, params?: unknown[]) {
          if (sql.includes("pg_try_advisory_lock")) return { rows: [{ acquired: true }] };
          if (sql.includes("pg_advisory_unlock")) return { rows: [{ unlocked: true }] };
          return clientQuery(sql, params);
        },
        release: client.release.bind(client),
      } as never;
    },
  } as never;
}

export function hostRuntimeOverrideForPlainUnitWorker(
  deps: UnitAgentWorkerDeps,
): Pick<AgentWorkerDeps, "useVercelSandbox"> {
  const hasSandboxRuntimeSeam =
    deps.sandboxLeaseManager !== undefined ||
    deps.sandboxProviderCheckoutGeneration !== undefined ||
    deps.probeVercelSandboxPresence !== undefined ||
    deps.claimSandboxRecovery !== undefined ||
    deps.pushWorkspace !== undefined ||
    deps.restorePersistentWorkspace !== undefined ||
    deps.pullWorkspace !== undefined ||
    deps.seedSandboxCapabilities !== undefined;
  return deps.useVercelSandbox === undefined && !hasSandboxRuntimeSeam ? { useVercelSandbox: false } : {};
}

export function fakeStore(provider: AgentSession["provider"] = "claude") {
  const session: AgentSession = {
    id: SESSION_ID,
    task_id: TASK_ID,
    provider,
    provider_session_id: null,
    provider_options: {},
    cwd_path: join(agentWorkerArtifactsRoot(), TASK_ID),
    status: "idle",
    created_at: new Date(),
    updated_at: new Date(),
    last_message_at: null,
    failure_count: 0,
    turn_count: 0,
    codex_usage_cumulative: null,
  };
  const messages: AgentEventEnvelope[] = [];
  const terminalMessages = new Map<string, AgentEventEnvelope>();
  const statusHistory: AgentSessionStatus[] = [];
  /** Every context-size observation the worker persisted, in order; null = "this turn measured none". */
  const lastContextTokensWrites: (number | null)[] = [];
  const finalizeCalls: Array<{
    status: AgentSessionStatus;
    opts:
      | {
          onlyIfInFlight?: boolean;
          providerObservation?: { failureKind: "runtime" | "transport" | "unavailable" | "no_progress" | null };
        }
      | undefined;
  }> = [];
  const hooks: { beforeFinalize: null | ((call: number) => void) } = { beforeFinalize: null };
  let finalizeCallCount = 0;
  return {
    session,
    messages,
    statusHistory,
    finalizeCalls,
    lastContextTokensWrites,
    /** Runs before each `finalizeWithTask`, so a test can move the session mid-turn. */
    hooks,
    store: {
      // Widened to the real `AgentSessionStore` contract: the store can miss,
      // and a fake that cannot made the missing-session branch untestable.
      async getById(): Promise<AgentSession | null> {
        return { ...session };
      },
      async getByTask() {
        return { ...session };
      },
      async getOrCreate() {
        return { ...session };
      },
      async setStatus(_id: string, s: AgentSessionStatus) {
        session.status = s;
        statusHistory.push(s);
      },
      async finalizeWithTask(
        _sessionId: string,
        _taskId: string,
        status: AgentSessionStatus,
        opts?: {
          onlyIfInFlight?: boolean;
          providerObservation?: { failureKind: "runtime" | "transport" | "unavailable" | "no_progress" | null };
          startFence?: AgentSessionStartFence;
          claimFence?: AgentSessionClaimFence;
        },
      ) {
        hooks.beforeFinalize?.(finalizeCallCount++);
        if (opts?.onlyIfInFlight && session.status !== "queued" && session.status !== "running") {
          return { flipped: false };
        }
        // Mirrors the real store's turn-start compare-and-set (`finalizeSessionAndTask`).
        if (
          opts?.startFence &&
          (claimNonceFromOptions(session.provider_options) !== opts.startFence.claimNonce ||
            stopGenerationFromOptions(session.provider_options) !== opts.startFence.stopGeneration)
        ) {
          return { flipped: false };
        }
        // Mirrors the real store's settle compare-and-set: the claim the worker picked up,
        // still in one of the statuses that count as unsettled.
        if (
          opts?.claimFence &&
          (!opts.claimFence.statuses.includes(session.status) ||
            claimNonceFromOptions(session.provider_options) !== opts.claimFence.claimNonce)
        ) {
          return { flipped: false };
        }
        finalizeCalls.push({ status, opts });
        session.status = status;
        statusHistory.push(status);
        return { flipped: true };
      },
      async updateProviderSessionId(
        _id: string,
        providerSessionId: string | null,
        providerModel?: string,
        providerSessionCore?: ProviderSessionCore,
      ) {
        session.provider_session_id = providerSessionId;
        if (providerSessionId === null) {
          delete session.provider_options.studio_provider_session_model;
          delete session.provider_options[PROVIDER_SESSION_CORE_OPTION];
        } else {
          if (providerModel) session.provider_options.studio_provider_session_model = providerModel;
          if (providerSessionCore) session.provider_options[PROVIDER_SESSION_CORE_OPTION] = providerSessionCore;
        }
      },
      async updateRuntimeCapabilityPromptDigest(_id: string, digest: string) {
        session.provider_options[RUNTIME_CAPABILITY_PROMPT_DIGEST_OPTION] = digest;
      },
      async updateCodexUsageCumulative(_id: string, cumulative: Record<string, unknown>) {
        session.codex_usage_cumulative = cumulative;
      },
      async updateLastContextTokens(_id: string, tokens: number | null) {
        lastContextTokensWrites.push(tokens);
      },
      async appendMessage(env: AgentEventEnvelope) {
        messages.push(env);
      },
      async appendTerminalMessages(
        turnId: string,
        inputs: readonly TerminalMessageInput[],
      ): Promise<readonly TerminalMessagePersistence[]> {
        return inputs.map((input) => {
          const key = `${turnId}:${input.idempotencyKey}`;
          const existing = terminalMessages.get(key);
          if (existing) return { envelope: existing, inserted: false };
          const envelope = {
            ...input,
            id: randomUUID(),
            seq: messages.reduce((max, item) => Math.max(max, item.seq), 0) + 1,
          } as AgentEventEnvelope;
          messages.push(envelope);
          terminalMessages.set(key, envelope);
          return { envelope, inserted: true };
        });
      },
      async settleTerminalBundle(input: TerminalBundleSettlementInput): Promise<TerminalBundleSettlementReceipt> {
        const appendTerminalMessages = (this as unknown as AgentSessionStore).appendTerminalMessages;
        if (!appendTerminalMessages) throw new Error("fake terminal appender missing");
        hooks.beforeFinalize?.(finalizeCallCount++);
        // Mirrors the real bundle's claim fence (`settleTerminalBundleInTransaction`).
        if (
          input.claimFence &&
          (!input.claimFence.statuses.includes(session.status) ||
            claimNonceFromOptions(session.provider_options) !== input.claimFence.claimNonce)
        ) {
          return {
            durable: true,
            ownsTerminalSettlement: false,
            effectiveTerminalStatus: null,
            messages: [],
            pushTransition: { flipped: false },
            turnOutcomeRecorded: false,
          };
        }
        const existing = input.messages.map((message) =>
          terminalMessages.get(`${input.turnId}:${message.idempotencyKey}`),
        );
        const exactReplay = existing.every((message) => message !== undefined);
        const inFlight = session.status === "queued" || session.status === "running";
        const completesStoppedTurn = session.status === "interrupted" && input.status === "interrupted" && !exactReplay;
        if (input.onlyIfInFlight !== false && !inFlight && !completesStoppedTurn) {
          // The real transaction rolls back tentative inserts when another
          // owner settled first. The fake must leave both transcript/index intact.
          return {
            durable: true,
            ownsTerminalSettlement: false,
            effectiveTerminalStatus: exactReplay ? input.status : null,
            messages: exactReplay
              ? existing.flatMap((envelope) => (envelope ? [{ envelope, inserted: false }] : []))
              : [],
            pushTransition: { flipped: false },
            turnOutcomeRecorded: false,
          };
        }
        const persisted = await appendTerminalMessages.call(this, input.turnId, input.messages);
        session.status = input.status;
        statusHistory.push(input.status);
        finalizeCalls.push({
          status: input.status,
          opts: {
            ...(input.onlyIfInFlight === false ? { onlyIfInFlight: false } : {}),
            providerObservation: input.providerObservation,
          },
        });
        if (input.turnOutcome) {
          session.turn_count += 1;
          session.failure_count = input.turnOutcome.failed ? session.failure_count + 1 : 0;
        }
        return {
          durable: true,
          ownsTerminalSettlement: !exactReplay,
          effectiveTerminalStatus: input.status,
          messages: persisted,
          pushTransition: { flipped: false },
          turnOutcomeRecorded: input.turnOutcome !== undefined,
        };
      },
      async updateLifecycleTiming(sessionId: string, messageId: string, timing: TurnTimingMetadata) {
        const message = messages.find((env) => env.session_id === sessionId && env.id === messageId);
        if (!message || message.content.type !== "lifecycle") return false;
        message.content = { ...message.content, timing };
        return true;
      },
      async loadMessages() {
        return messages.slice();
      },
      async latestSeq() {
        return messages.reduce((acc, e) => Math.max(acc, e.seq), 0);
      },
      async recordTurnOutcome(_id: string, { failed }: { failed: boolean }) {
        session.turn_count += 1;
        session.failure_count = failed ? session.failure_count + 1 : 0;
        return { failureCount: session.failure_count, turnCount: session.turn_count };
      },
    } satisfies AgentSessionStore,
  };
}

export function fakeBus() {
  const published: AgentEventEnvelope[] = [];
  const sidePublished: Array<{ sessionId: string; event: { type: string; payload: Record<string, unknown> } }> = [];
  const callbacks = new Set<ChatEventCallback>();
  return {
    published,
    sidePublished,
    bus: {
      publish(env) {
        published.push(env);
        for (const cb of callbacks) cb(env);
      },
      subscribe(_id, cb) {
        callbacks.add(cb);
        return () => callbacks.delete(cb);
      },
      subscriberCount(_id) {
        return callbacks.size;
      },
      publishSide(sessionId, event) {
        sidePublished.push({ sessionId, event });
      },
      subscribeSide() {
        return () => {};
      },
      shutdown() {
        callbacks.clear();
      },
    } satisfies ChatEventBus,
  };
}

interface FakeQueue {
  jobs: QueueJob[];
  /** Jobs held in the queue with a future not-before: found by `getJob`, never dequeued. */
  delayed: QueueJob[];
  acked: string[];
  nacked: string[];
  nackDelays: number[];
  deferred: string[];
  deferDelays: Array<number | undefined>;
  deferAttempts: string[];
  commitAttempts: string[];
  discardAttempts: string[];
  manager: {
    enqueue: (j: QueueJob) => Promise<void>;
    dequeue: () => Promise<ClaimedQueueJob | null>;
    dequeueBlocking?: (options?: QueueDequeueOptions) => Promise<ClaimedQueueJob | null>;
    ack: (id: string) => Promise<void>;
    nack: (id: string, options?: { delayMs?: number }) => Promise<void>;
    defer: (id: string, claimToken: string, options?: { delayMs?: number }) => Promise<void>;
    prepareDefer: (id: string, claimToken: string, options: QueueDeferOptions) => Promise<void>;
    commitDefer: (id: string, claimToken: string) => Promise<void>;
    releaseDefer: (id: string, claimToken: string) => Promise<void>;
    discardPreparedDefer: (id: string, claimToken: string) => Promise<void>;
    getJob: (id: string) => Promise<QueueJob | null>;
    getQueuedJob: (id: string) => Promise<QueueJob | null>;
    getStats: () => Promise<unknown>;
    getRemainingCapacity: () => Promise<number>;
    recoverStaleEntries: () => Promise<number>;
    cleanup: () => Promise<void>;
  };
}

export function fakeQueue(
  options: {
    requeueOnNack?: boolean;
    failDeferCount?: number;
    failPrepareCount?: number;
    failCommitCount?: number;
    failDiscardCount?: number;
    requeueOnDefer?: boolean;
    onDefer?: () => void;
    onPrepareAttempt?: () => void;
    onCommit?: () => void;
    onRelease?: () => void;
    now?: () => number;
  } = {},
): FakeQueue {
  const jobs: QueueJob[] = [];
  const delayed: QueueJob[] = [];
  const inFlight = new Map<string, QueueJob>();
  const acked: string[] = [];
  const nacked: string[] = [];
  const nackDelays: number[] = [];
  const deferred: string[] = [];
  const deferDelays: Array<number | undefined> = [];
  const deferAttempts: string[] = [];
  const commitAttempts: string[] = [];
  const discardAttempts: string[] = [];
  return {
    jobs,
    delayed,
    acked,
    nacked,
    nackDelays,
    deferred,
    deferDelays,
    deferAttempts,
    commitAttempts,
    discardAttempts,
    manager: {
      async enqueue(j) {
        jobs.push(j);
      },
      async getJob(id) {
        return jobs.find((job) => job.id === id) ?? delayed.find((job) => job.id === id) ?? inFlight.get(id) ?? null;
      },
      async getQueuedJob(id) {
        return jobs.find((job) => job.id === id) ?? delayed.find((job) => job.id === id) ?? inFlight.get(id) ?? null;
      },
      async dequeue() {
        const job = jobs.shift() ?? null;
        if (job) inFlight.set(job.id, job);
        return job ? { ...job, claim_token: randomUUID() } : null;
      },
      async ack(id) {
        acked.push(id);
        inFlight.delete(id);
      },
      async nack(id, nackOptions) {
        nacked.push(id);
        nackDelays.push(nackOptions?.delayMs ?? 0);
        if (options.requeueOnNack) {
          const job = inFlight.get(id);
          if (job) jobs.push({ ...job, attempts: (job.attempts ?? 0) + 1 });
        }
        inFlight.delete(id);
      },
      async defer(id, _claimToken, deferOptions) {
        deferAttempts.push(id);
        if (deferAttempts.length <= (options.failDeferCount ?? 0)) {
          throw new Error("transient defer failure");
        }
        deferred.push(id);
        deferDelays.push(deferOptions?.delayMs);
        const job = inFlight.get(id);
        if (job && options.requeueOnDefer !== false) jobs.push(job);
        inFlight.delete(id);
      },
      async prepareDefer(id, _claimToken, deferOptions) {
        deferAttempts.push(id);
        options.onPrepareAttempt?.();
        if (deferAttempts.length <= (options.failPrepareCount ?? 0)) {
          throw new Error("transient defer preparation failure");
        }
        const job = inFlight.get(id);
        if (job) {
          job.deferral =
            job.deferral?.reason === deferOptions.reason
              ? { ...job.deferral, not_before: deferOptions.notBefore, count: job.deferral.count + 1, prepared: true }
              : {
                  reason: deferOptions.reason,
                  first_deferred_at: new Date((options.now ?? Date.now)()),
                  not_before: deferOptions.notBefore,
                  count: 1,
                  prepared: true,
                };
        }
        options.onDefer?.();
      },
      async commitDefer(id) {
        commitAttempts.push(id);
        options.onCommit?.();
        if (commitAttempts.length <= (options.failCommitCount ?? 0)) {
          throw new Error("transient defer commit failure");
        }
        const job = inFlight.get(id);
        if (job?.deferral) job.deferral.prepared = true;
      },
      async releaseDefer(id) {
        deferred.push(id);
        const job = inFlight.get(id);
        if (job?.deferral) job.deferral.prepared = false;
        if (job && options.requeueOnDefer !== false) jobs.push(job);
        inFlight.delete(id);
        options.onRelease?.();
      },
      async discardPreparedDefer(id) {
        discardAttempts.push(id);
        if (discardAttempts.length <= (options.failDiscardCount ?? 0)) {
          throw new Error("transient defer discard failure");
        }
        acked.push(id);
        inFlight.delete(id);
      },
      async getStats() {
        return {};
      },
      async getRemainingCapacity() {
        return 100;
      },
      async recoverStaleEntries() {
        return 0;
      },
      async cleanup() {
        return undefined;
      },
    },
  };
}

export function runtimeServerRow(overrides: Partial<RuntimeServerRow> = {}): RuntimeServerRow {
  return {
    id: "srv-worker",
    team_id: TEAM_ID,
    project_id: PROJECT_ID,
    provider: "digitalocean",
    name: "awesomic-rt-srv-worker",
    status: "active",
    health_status: "healthy",
    region: "nyc3",
    provider_size_slug: "s-2vcpu-4gb",
    provider_image_slug: "ubuntu-24-04-x64",
    external_droplet_id: "123",
    provider_action_id: null,
    firewall_id: null,
    vpc_uuid: null,
    public_ipv4: "203.0.113.10",
    private_ipv4: null,
    runner_url: "https://runner.example",
    runner_version: "test",
    bootstrap_version: "test",
    ssh_key_fingerprint: null,
    provider_project_id: null,
    provider_tags: [],
    provider_metadata: {},
    provider_price_cents: 2400,
    markup_percent: 20,
    awesomic_price_cents: 2900,
    currency: "usd",
    stripe_checkout_session_id: null,
    stripe_subscription_id: null,
    stripe_price_id: null,
    purchased_by: USER_ID,
    checkout_idempotency_key: null,
    provision_lease_expires_at: null,
    created_at: new Date(0),
    updated_at: new Date(0),
    ...overrides,
  };
}

export function runtimeAttachment(server = runtimeServerRow()): ActiveProjectAttachment {
  return {
    server,
    attachment: {
      id: "att-worker",
      runtime_server_id: server.id,
      project_id: server.project_id,
      status: "active",
      workspace_path: "/srv/project",
      public_port: null,
      start_command: null,
      leased_by: null,
      heartbeat_at: null,
      sync_cursor: null,
      dev_server_process_id: null,
      preview_url: null,
      last_healthcheck_at: null,
      last_log_cursor: null,
      created_at: new Date(0),
      updated_at: new Date(0),
    },
  };
}

export function payloadJob(payload: AgentTurnJobPayload): QueueJob {
  return {
    id: randomUUID(),
    run_id: payload.sessionId,
    session_key: `agent:${payload.sessionId}`,
    priority: "normal",
    payload: { kind: AGENT_TURN_JOB_TYPE, ...payload } as unknown as Record<string, unknown>,
    created_at: new Date(),
  };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

const FIRST_WAIT_FOR_WARMUP_MS = 2_000;
let firstWaitForWarmupAvailable = true;

export async function waitFor(pred: () => boolean, timeoutMs: number): Promise<void> {
  const start = Date.now();
  let effectiveTimeoutMs = timeoutMs;
  while (true) {
    if (pred()) return;
    const elapsedMs = Date.now() - start;
    // Fast guard-only waits must not consume the process-wide startup allowance:
    // the first wait that reaches its deadline may pay Bun's lazy module/SDK import cost.
    if (firstWaitForWarmupAvailable && elapsedMs >= timeoutMs) {
      firstWaitForWarmupAvailable = false;
      effectiveTimeoutMs += FIRST_WAIT_FOR_WARMUP_MS;
      console.debug(`[agent-worker-test-kit] extending first timed-out wait by ${FIRST_WAIT_FOR_WARMUP_MS}ms`);
    }
    if (elapsedMs >= effectiveTimeoutMs) break;
    await sleep(10);
  }
  if (!pred()) throw new Error(`waitFor timed out after ${effectiveTimeoutMs}ms`);
}
