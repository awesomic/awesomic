import { isAbsolute, join, relative } from "node:path";
import type { ProviderSubscriptionErrorCode } from "@/integrations/provider-subscription-contract.ts";
import { estimateTurnTokenCostUsd } from "@/monitoring/cost-aggregator.ts";
import type { TurnTranscriptSizes } from "@/queue/unreported-turn-usage-estimate.ts";
import type { AgentFilesystemPolicy } from "@/runtime/agent-filesystem-policy.ts";
import type { RuntimeProxyTokens } from "@/runtime/runtime-proxy-tokens.ts";
import { createLogger, formatErrorChain } from "@/shared/logger.ts";
import type { AgentProviderId, FileWritePayload } from "@/shared/types/events.ts";
import type { SandboxHandle } from "../../sandbox/backend.ts";
import {
  buildIsolatedChildFilesystemPolicy,
  buildSharedTreeChildFilesystemPolicy,
} from "../agent-filesystem-policy-builder.ts";
import { fitDerivedEffortToTrial, type TrialModelPolicy } from "../model-capabilities/trial-model-policy.ts";
import { ProviderSubscriptionTurnError } from "../provider-auth/errors.ts";
import { redactCustomProxyError, sanitizePersonalProviderEvent } from "../provider-auth/failure-classifier.ts";
import {
  STUDIO_PROVIDER_UNAVAILABLE_PUBLIC_MESSAGE,
  studioProviderBillingRefusal,
} from "../provider-auth/studio-provider-billing.ts";
import type { CursorFirstExecutionRoute } from "../providers/cursor/routing.ts";
import type { NormalizedEvent, ProviderOperationalFailureKind, TokenUsage } from "../providers/normalized-event.ts";
import type { AgentProvider, AgentSandboxMode, ProviderAuthInput, ProviderRunResult } from "../providers/provider.ts";
import type { AgentProviderRegistry } from "../providers/registry.ts";
import { DEFAULT_MODEL_BY_PROVIDER } from "../turn-start.ts";
import { workspaceMutationPathFromToolUse } from "../turn-touched-files.ts";
import { appendUsageDelta, createUsageAccumulator, resolveUsage, type UsageAccumulator } from "../usage-accumulator.ts";
import type { WorkspaceIgnoreRules } from "../workspace-ignore-rules.ts";
import { callerPrivateRoots, withChildLocationNote } from "./child-location-note.ts";
import { createChildTranscriptSizes, observeChildTranscriptEvent } from "./child-transcript-sizes.ts";
import { type AgentCallInputInit, type AgentCallResult, createAgentCallInput } from "./contract.ts";
import {
  type IsolatedChildWorkspace,
  type PrepareIsolatedChildWorkspace,
  type PrepareSharedTreeChildRoots,
  prepareIsolatedChildWorkspace,
  prepareSharedTreeChildRoots,
  type SharedTreeChildOwnership,
  type SharedTreeChildRoots,
} from "./workspace-isolation.ts";

const log = createLogger("agent-call-runner");

/**
 * How long a stopped child may keep reporting its final events (usage) before
 * it is cut off, so a child stopped at turn end still reports the usage it is
 * billed for before the turn settles.
 */
export const CHILD_STOP_DRAIN_MS = 14_000;
/** How long a stopped child's process gets to be confirmed dead before the runner logs it as unconfirmed. */
const CHILD_KILL_CONFIRM_MS = 8_000;
/** The confirmation always gets at least this long, even after a full drain. */
export const CHILD_KILL_CONFIRM_FLOOR_MS = 4_000;
/** Drain plus confirmation, measured from the stop request. */
export const CHILD_STOP_TOTAL_MS = 20_000;
/**
 * The whole stop path, measured from the stop request: drain, change scan,
 * kill confirmation, hand-back and cleanup.
 * Kept well under the turn host's 30s stop wait (`RUN_AGENT_STOP_WAIT_MS`), so
 * the child's writes reach the turn's tracker before the turn snapshots them.
 * Cleanup still running at the deadline finishes in the background.
 */
export const CHILD_STOP_DEADLINE_MS = 25_000;
/**
 * Whether a provider's child stream reports usage while it runs (`usage.delta`),
 * so the runner itself can stop it at its spend ceiling. Codex reports usage
 * only when its CLI exits. Exhaustive over the closed provider set: a new
 * provider must say.
 */
export const CHILD_LIVE_SPEND_BY_PROVIDER: Readonly<Record<AgentProviderId, boolean>> = {
  claude: true,
  opencode: true,
  cursor: true,
  codex: false,
};
/** What a child stopped at its own spend ceiling reports. */
export function childSpendLimitMessage(maxBudgetUsd: number): string {
  return `Stopped: this sub-agent reached its $${maxBudgetUsd.toFixed(2)} spend limit.`;
}
/** What a child that was stopped (Stop, turn end, cancelled call) reports. */
export const CHILD_STOPPED_MESSAGE = "Stopped";

export interface AgentCallRunnerOptions {
  cwd: string;
  /** Parent chat's private provider/capability root. */
  chatContextRoot?: string | null;
  registry: AgentProviderRegistry;
  abortSignal?: AbortSignal;
  /** Remaining server-derived spend allowance shared with host provider calls. */
  maxBudgetUsd?: number;
  /** Auth-free server-derived parent authority for Studio-funded children. */
  filesystemPolicy?: AgentFilesystemPolicy;
  onEvent?: (event: NormalizedEvent) => void;
  /**
   * A file a child working in the parent's own tree (no `isolateWorkspace`)
   * reported writing. The parent turn records it with its own writes so the
   * end-of-turn project sync picks it up. Deletions are never forwarded: a
   * child's report is not deletion authority (the pull or watcher is).
   */
  onSharedWorkspaceWrite?: (path: string) => void;
  /**
   * Parent turn's sandbox handle. Fusion children MUST execute inside the same
   * Vercel sandbox/microVM as the root (when present) so they (a) stay inside
   * the egress allowlist + per-sandbox billing boundary and (b) avoid Codex
   * nesting its own bubblewrap/landlock sandbox on the host worker — which fails
   * with "No permissions to create a new namespace" in the Docker container
   * (AGENTS.md § Conditional gotchas). When a sandbox is present the Codex adapter
   * forces `danger-full-access` inside the VM, so the child's read_only/write
   * mode hint is intentionally ignored for the OS sandbox (read_only stays
   * enforced by `allowedToolsForMode` + `permissionMode`).
   */
  sandbox?: SandboxHandle | null;
  /** Stateless `sbx_` bearer token for host proxy routes (Vercel microVMs). */
  sandboxProxyToken?: string;
  /** Per-audience revocable `rt_` broker tokens (DigitalOcean runtimes). */
  sandboxProxyTokens?: RuntimeProxyTokens;
  /**
   * Fired once per child after it settles, carrying the child's OWN provider +
   * model + token usage. The host wires this to bill each child as its own
   * `usage_records` row and to feed the session cost guard — otherwise every
   * Fusion child runs
   * entirely unmetered. Per-child so cross-provider tokens are never summed into
   * the root's single model (which would misprice and trip the Codex
   * cumulative-delta logic).
   */
  onChildUsage?: (usage: AgentCallChildUsage) => unknown | Promise<unknown>;
  /**
   * Fired after each accepted child usage.delta with the child's running
   * accumulated token snapshot. The host uses this for live cost-guard estimates
   * only; it must not persist rows or it would double-record the final child bill.
   */
  onChildUsageDelta?: (usage: AgentCallChildUsage) => unknown | Promise<unknown>;
  /**
   * Fired once instead of `onChildUsage` when a child's provider ran but
   * reported no usage (a Cursor child that was stopped, paused or crashed before
   * its final record), with the child's own transcript by size. The host
   * decides whether that provider's silence warrants a $0 estimate
   * (queue/unreported-turn-usage-estimate.ts); it is never spend.
   */
  onChildUnreportedUsage?: (usage: AgentCallChildUnreportedUsage) => unknown | Promise<unknown>;
  /**
   * Called after a child execution route is selected but before the provider
   * starts. Cursor callers use this to atomically claim the paid occurrence.
   */
  beforeChildRun?: (execution: AgentCallChildExecution) => boolean | Promise<boolean>;
  /** Durable, child-safe provider-health observation after a real child attempt. */
  onChildProviderObservation?: (observation: AgentCallChildProviderObservation) => unknown | Promise<unknown>;
  /**
   * The acting person's own connection for this child's provider (a custom
   * proxy), asked once the route is chosen and the run authorized. Null keeps
   * the child Studio-funded. A failure fails this child: it never falls back to
   * Studio silently, as a root turn's proxy never does.
   */
  resolveChildProviderAuth?: (request: AgentCallChildAuthRequest) => Promise<AgentCallChildProviderAuth | null>;
  /**
   * Whether a child of this provider would run on the person's own proxy, asked
   * without opening it (`ChildProxyAuth.hasProxy`). Only a writer still queued
   * when Studio's balance runs out asks it: a Studio-funded one stops there,
   * one on its own proxy keeps its place, as a running child would.
   */
  childHasOwnProxy?: (provider: AgentProviderId, model: string | undefined) => Promise<boolean>;
  /** Shared Cursor-first policy, with worker-supplied health/budget facts. */
  resolveChildExecutionRoute?: (input: AgentCallRouteRequest) => Promise<CursorFirstExecutionRoute>;
  /**
   * Seam for the isolated child-workspace copy used when `input.isolateWorkspace`
   * is set. Defaults to the real sandbox/host implementation; tests inject a fake
   * to assert the child ran in an isolated cwd without touching the filesystem.
   */
  prepareChildWorkspace?: PrepareIsolatedChildWorkspace;
  /** A project VM turn's `ignore` rules: an isolated child's copy leaves out what Files never holds. */
  workspaceIgnore?: WorkspaceIgnoreRules;
  /** Seam for a shared-tree child's own context/temp roots; tests inject a fake. */
  prepareSharedTreeChildRoots?: PrepareSharedTreeChildRoots;
  /**
   * The child's and parent chat's uids (and the project group), when the
   * runtime gives each its own (Vercel); null elsewhere. Decides which tree
   * changes are the child's and to whom its created files are handed back.
   */
  sharedTreeChildOwnership?: (childPolicy: AgentFilesystemPolicy) => SharedTreeChildOwnership | null;
  /** Server UUID seam for deterministic focused tests. */
  createChildId?: () => string;
  /** Stop-deadline seam for focused tests; production uses `CHILD_STOP_DEADLINE_MS`. */
  stopDeadlineMs?: number;
  /**
   * The free trial's policy for this turn, when the person who sent it runs on
   * a trial.
   *
   * A child inherits the root's tier, and the root's tier may be one its MODEL
   * pins (Kimi K3 runs only at Extra High, which the trial allows because the
   * model pins it). The pin is inert for the model that carries it and not
   * inert for the child: a child on an adjustable model inherited Extra High
   * from a root that runs Kimi. So the policy is applied to the child's own
   * model and tier here, where the child is actually sent to the provider.
   */
  trialModelPolicy?: TrialModelPolicy | null;
}

export interface AgentCallRouteRequest {
  requestedProvider: AgentProviderId;
  requestedModel?: string;
  reasoningEffort?: import("../providers/provider.ts").AgentReasoningEffort;
  /** The caller named this provider: route it natively, never to a substitute. */
  exactProvider?: boolean;
}

export interface AgentCallChildUsage {
  occurrenceId: string;
  /** Stable across redelivery; absent for callers that do not persist Fusion billing. */
  billingOccurrenceKey?: string;
  provider: AgentProviderId;
  model: string | null;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  reasoningTokens?: number;
  costUsd?: number;
}

export interface AgentCallChildExecution {
  occurrenceId: string;
  billingOccurrenceKey?: string;
  provider: AgentProviderId;
  model: string | null;
}

export interface AgentCallChildAuthRequest extends AgentCallChildExecution {
  sandbox: SandboxHandle | null;
  /** The child's own stop: a proxy switched off mid-run aborts this child only. */
  abortController: AbortController;
}

export interface AgentCallChildProviderAuth {
  providerAuth: ProviderAuthInput;
  /** Called once after the child settled, with how it ended; `errorCode` when its proxy's kill switch stopped it. */
  finalize(outcome: {
    successful: boolean;
    errorMessage: string | null;
    errorCode?: ProviderSubscriptionErrorCode | null;
  }): Promise<void>;
  /**
   * The finalize missed the child's stop deadline and keeps running in the
   * background. Called synchronously before the runner returns, so the host
   * contains the proxy turn as not closed (fail closed) before it decides what
   * happens to the sandbox; a late finalize never lifts that.
   */
  abandon(): void;
}

export interface AgentCallChildUnreportedUsage extends AgentCallChildExecution {
  transcript: TurnTranscriptSizes;
}

export interface AgentCallChildProviderObservation extends AgentCallChildExecution {
  operationalFailureKind: ProviderOperationalFailureKind | null;
}

/** Per-call options: `abortSignal` stops this one child (the turn's own signal still stops every child). */
/**
 * How long a stopped child's process gets to be confirmed dead. Measured from
 * the stop request so drain plus confirmation stay within `CHILD_STOP_TOTAL_MS`
 * (inside the turn host's `RUN_AGENT_STOP_WAIT_MS`), but never less than
 * `CHILD_KILL_CONFIRM_FLOOR_MS`, so a full drain still leaves time to confirm.
 */
export function childKillConfirmWaitMs(stopRequestedAt: number, now: number): number {
  const sinceStop = Math.max(0, now - stopRequestedAt);
  return Math.max(CHILD_KILL_CONFIRM_FLOOR_MS, Math.min(CHILD_KILL_CONFIRM_MS, CHILD_STOP_TOTAL_MS - sinceStop));
}

/** Wait (bounded) for a stopped child's interrupt to confirm its process is gone; log when it does not. */
async function awaitChildStopped(
  interrupting: Promise<void>,
  occurrenceId: string,
  stopRequestedAt: number,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const confirmed = await Promise.race([
    interrupting.then(() => true),
    new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), childKillConfirmWaitMs(stopRequestedAt, Date.now()));
      timer.unref?.();
    }),
  ]);
  clearTimeout(timer);
  if (!confirmed) log.warn("sub-agent process stop was not confirmed", { occurrence_id: occurrenceId });
}

const STOP_DEADLINE_REACHED = Symbol("stop-deadline-reached");
const LAUNCH_STOPPED = Symbol("launch-stopped");

/**
 * `work`, or `LAUNCH_STOPPED` as soon as `signal` aborts: a stopped launch never
 * waits out a slow setup step. What the step yields after the stop goes to
 * `discard` (remove the copy), so nothing it holds leaks.
 */
async function unlessStopped<T>(
  work: Promise<T>,
  signal: AbortSignal,
  discard: (late: T) => unknown,
): Promise<T | typeof LAUNCH_STOPPED> {
  let listener: (() => void) | undefined;
  const stopped = new Promise<typeof LAUNCH_STOPPED>((resolve) => {
    listener = () => resolve(LAUNCH_STOPPED);
    if (signal.aborted) listener();
    else signal.addEventListener("abort", listener, { once: true });
  });
  try {
    const first = await Promise.race([work, stopped]);
    if (first === LAUNCH_STOPPED) {
      void work.then(discard).catch((error: unknown) => {
        log.warn("stopped sub-agent setup did not settle cleanly", { error: formatErrorChain(error) });
      });
    }
    return first;
  } finally {
    if (listener) signal.removeEventListener("abort", listener);
  }
}

/**
 * One deadline for a stopped child's whole stop path: armed when the child is
 * stopped (`CHILD_STOP_DEADLINE_MS` from then), never before, so a child that
 * ends on its own cleans up unhurried. `within` gives up waiting at the
 * deadline; the work itself keeps running.
 */
function armStopDeadline(
  signal: AbortSignal,
  deadlineMs: number = CHILD_STOP_DEADLINE_MS,
): {
  within<T>(work: Promise<T>): Promise<T | typeof STOP_DEADLINE_REACHED>;
  clear(): void;
} {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reach!: () => void;
  const reached = new Promise<typeof STOP_DEADLINE_REACHED>((resolve) => {
    reach = () => resolve(STOP_DEADLINE_REACHED);
  });
  const arm = (): void => {
    timer = setTimeout(reach, deadlineMs);
    timer.unref?.();
  };
  if (signal.aborted) arm();
  else signal.addEventListener("abort", arm, { once: true });
  return {
    within: (work) => Promise.race([work, reached]),
    clear() {
      signal.removeEventListener("abort", arm);
      if (timer) clearTimeout(timer);
    },
  };
}

/**
 * Where a `workspace_write` child stands with the shared-tree writer lock:
 * `queued` behind another writer, then `acquired` when its turn comes. Told
 * only to a child that had to queue.
 */
export type AgentCallWriterQueueState = "queued" | "acquired";

export interface AgentCallOptions {
  abortSignal?: AbortSignal;
  /** This child's place at the shared-tree writer lock, so its caller can say it has not started yet. */
  onWriterQueue?: (state: AgentCallWriterQueueState) => void;
  /** This child's own spend ceiling, computed when it starts; the tighter of it and the runner's wins. */
  maxBudgetUsd?: number;
  /**
   * Studio's balance for this chat ran out. It stops a Studio-funded child only:
   * a child on the person's own proxy spends none of it.
   */
  studioBalanceExhausted?: AbortSignal;
}

export interface AgentCallRunner {
  run(input: AgentCallInputInit, call?: AgentCallOptions): Promise<AgentCallResult>;
  runMany(inputs: readonly AgentCallInputInit[]): Promise<AgentCallResult[]>;
}

interface PreparedAgentCall {
  input: ReturnType<typeof createAgentCallInput>;
  provider: AgentProvider;
}

export function createAgentCallRunner(options: AgentCallRunnerOptions): AgentCallRunner {
  const writerLock = new WriterLock();
  return {
    run(input, call) {
      return runPreparedAgentCall(prepareAgentCall(input, options), options, writerLock, call);
    },
    runMany(inputs) {
      const prepared = inputs.map((input) => prepareAgentCall(input, options));
      return Promise.all(prepared.map((input) => runPreparedAgentCall(input, options, writerLock)));
    },
  };
}

function prepareAgentCall(rawInput: AgentCallInputInit, options: AgentCallRunnerOptions): PreparedAgentCall {
  const input = createAgentCallInput(rawInput);
  const provider = options.registry.select(input.provider);
  return { input, provider };
}

async function runPreparedAgentCall(
  prepared: PreparedAgentCall,
  options: AgentCallRunnerOptions,
  writerLock: WriterLock,
  call?: AgentCallOptions,
): Promise<AgentCallResult> {
  const { input, provider } = prepared;
  const run = async () => runProviderChild(provider, input, options, call);
  if (input.mode !== "workspace_write") return run();
  const requestedModel = input.model ?? DEFAULT_MODEL_BY_PROVIDER[provider.id];
  // The same stops `runProviderChild` links: a child stopped while it queues
  // leaves the queue at once and starts nothing.
  const leave = new AbortController();
  linkAbort(options.abortSignal, leave);
  linkAbort(call?.abortSignal, leave);
  // Studio's balance stops a Studio-funded child while it queues, as it does one running
  // (`runProviderChild`); one on the person's own proxy keeps its place.
  const balance = call?.studioBalanceExhausted;
  const balanceUsedUp = (): void => {
    void queuedChildIsStudioFunded(input, requestedModel, options).then((studioFunded) => {
      if (studioFunded) leave.abort();
    });
  };
  try {
    return await writerLock.runExclusive(run, {
      signal: leave.signal,
      onQueue(state) {
        if (balance && state === "queued") {
          if (balance.aborted) balanceUsedUp();
          else balance.addEventListener("abort", balanceUsedUp, { once: true });
        } else if (balance && state === "acquired") {
          balance.removeEventListener("abort", balanceUsedUp);
        }
        call?.onWriterQueue?.(state);
      },
      stopped: () =>
        childStoppedBeforeLaunch(input.occurrenceId, provider.id, options.onEvent, {
          agentName: AGENT_DISPLAY_NAMES[input.provider],
          model: requestedModel,
        }),
    });
  } finally {
    // However it left the queue (it ran, or a stop took it out), the turn's balance no longer holds this child.
    balance?.removeEventListener("abort", balanceUsedUp);
  }
}

/**
 * Whether a queued writer would be Studio-funded, before its proxy is opened.
 * Without a proxy resolver nothing can pay for it but Studio. When the answer
 * is unknown it keeps its place: once it runs, the check after its auth stops
 * it all the same (`runProviderChild`), only later.
 */
async function queuedChildIsStudioFunded(
  input: ReturnType<typeof createAgentCallInput>,
  model: string | undefined,
  options: AgentCallRunnerOptions,
): Promise<boolean> {
  if (!options.resolveChildProviderAuth) return true;
  if (!options.childHasOwnProxy) return false;
  try {
    return !(await options.childHasOwnProxy(input.provider, model));
  } catch (error) {
    log.warn("queued sub-agent funding check failed; it keeps its place", {
      occurrence_id: input.occurrenceId,
      error: formatErrorChain(error),
    });
    return false;
  }
}

async function runProviderChild(
  requestedProvider: AgentProvider,
  input: ReturnType<typeof createAgentCallInput>,
  options: AgentCallRunnerOptions,
  call?: AgentCallOptions,
): Promise<AgentCallResult> {
  const callAbortSignal = call?.abortSignal;
  const callMaxBudgetUsd = call?.maxBudgetUsd;
  let maxBudgetUsd =
    callMaxBudgetUsd === undefined
      ? options.maxBudgetUsd
      : Math.min(callMaxBudgetUsd, options.maxBudgetUsd ?? Number.POSITIVE_INFINITY);
  const abortController = new AbortController();
  linkAbort(options.abortSignal, abortController);
  linkAbort(callAbortSignal, abortController);
  const agentName = AGENT_DISPLAY_NAMES[input.provider];
  const requestedModel = input.model ?? DEFAULT_MODEL_BY_PROVIDER[requestedProvider.id];
  // A call stopped while it waited (for the shared-tree writer lock, say) starts
  // nothing: no route, no paid claim, no provider.
  if (abortController.signal.aborted) {
    return childStoppedBeforeLaunch(input.occurrenceId, requestedProvider.id, options.onEvent, {
      agentName,
      model: requestedModel,
    });
  }
  const stopDeadline = armStopDeadline(abortController.signal, options.stopDeadlineMs);
  const state: ResultState = {
    text: [],
    usage: {},
    usageAccumulator: createUsageAccumulator(),
    // Set from the prompt actually sent, as the provider starts (below).
    transcript: null,
    dirtyFiles: new Set(),
    pendingWrites: new Map(),
    isolatedWorkspace: input.isolateWorkspace === true,
  };

  let timeout: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  let attemptedExecution = false;
  let provider = requestedProvider;
  let selectedModel = requestedModel;
  // The model the adapter is SENT, which must be the one this run announced and
  // authorized. It used to be `input.model`, so a child started without an
  // explicit model handed the adapter `undefined` and let the adapter's own
  // default decide — and that default disagreed with
  // `DEFAULT_MODEL_BY_PROVIDER`, so the transcript announced one model while the
  // CLI ran another. Resolving it here makes announced and executed the same
  // value by construction rather than by two constants happening to match.
  let providerModel = requestedModel;
  let run: ProviderRunResult | null = null;
  let workspace: IsolatedChildWorkspace | null = null;
  let childFilesystemPolicy = options.filesystemPolicy;
  let sharedRoots: SharedTreeChildRoots | null = null;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  let interrupting: Promise<void> | null = null;
  let stopRequestedAt: number | undefined;
  // Set when the runner stopped the child at its ceiling; outlives what the interrupted stream reports.
  let spendLimitMessage: string | undefined;
  let childAuth: AgentCallChildProviderAuth | null = null;
  const stoppedBeforeLaunch = (): AgentCallResult =>
    childStoppedBeforeLaunch(input.occurrenceId, requestedProvider.id, options.onEvent, {
      agentName,
      model: provider.id === "cursor" ? requestedModel : selectedModel,
      ...(provider.id === "cursor" ? { executionProvider: provider.id, executionModel: selectedModel } : {}),
    });

  try {
    // The trial's policy, applied to THIS child's model and tier before the
    // route is chosen: the route picks a model that runs the tier asked for,
    // so it has to see the tier the child will actually run at.
    const requestedEffort = fitDerivedEffortToTrial(
      options.trialModelPolicy ?? null,
      requestedModel,
      input.reasoningEffort,
    );
    const route = options.resolveChildExecutionRoute
      ? await options.resolveChildExecutionRoute({
          requestedProvider: requestedProvider.id,
          requestedModel,
          reasoningEffort: requestedEffort,
          ...(input.exactProvider ? { exactProvider: true } : {}),
        })
      : null;
    if (route) {
      provider = options.registry.select(route.effectiveProvider);
      selectedModel = route.effectiveModel ?? requestedModel;
      // Both branches send the selected model. The same-provider branch used to
      // pass `input.model` straight through, which is the `undefined` case
      // above; a route that selected a model is exactly the thing the adapter
      // must be told about.
      providerModel = selectedModel;
    }
    // Isolate read-only Fusion proposers in a throwaway copy of the workspace so
    // they cannot mutate the shared artifact the parent writes or race each other
    // (Pattern A). Done inside the try so a seed failure fails only THIS child
    // (status `failed`) rather than rejecting the whole runMany fan-out.
    if (input.isolateWorkspace) {
      const prepare = options.prepareChildWorkspace ?? prepareIsolatedChildWorkspace;
      childFilesystemPolicy = options.filesystemPolicy
        ? buildIsolatedChildFilesystemPolicy(options.filesystemPolicy, options.createChildId).policy
        : undefined;
      // A Stop during the copy does not wait it out: a copy that lands later is removed.
      const prepared = await unlessStopped(
        prepare({
          parentCwd: options.cwd,
          occurrenceId: input.occurrenceId,
          sandbox: options.sandbox ?? null,
          ...(childFilesystemPolicy ? { filesystemPolicy: childFilesystemPolicy } : {}),
          ...(options.workspaceIgnore ? { ignore: options.workspaceIgnore } : {}),
          signal: abortController.signal,
        }),
        abortController.signal,
        (late) => late.cleanup(),
      );
      if (prepared === LAUNCH_STOPPED) return stoppedBeforeLaunch();
      workspace = prepared;
    } else if (options.filesystemPolicy) {
      // A child in the parent's own tree keeps the project root but never the
      // parent's chat context or turn temp: those hold the parent's provider
      // state and Studio tool credentials (`buildSharedTreeChildFilesystemPolicy`).
      childFilesystemPolicy = buildSharedTreeChildFilesystemPolicy(
        options.filesystemPolicy,
        options.createChildId,
      ).policy;
      sharedRoots = await (options.prepareSharedTreeChildRoots ?? prepareSharedTreeChildRoots)({
        sandbox: options.sandbox ?? null,
        filesystemPolicy: childFilesystemPolicy,
        ownership: options.sharedTreeChildOwnership?.(childFilesystemPolicy) ?? null,
      });
    }
    const childCwd = workspace?.cwd ?? options.cwd;
    const execution = {
      occurrenceId: input.occurrenceId,
      ...(input.billingOccurrenceKey !== undefined ? { billingOccurrenceKey: input.billingOccurrenceKey } : {}),
      provider: provider.id,
      model: selectedModel ?? null,
    };
    // Stopped while it was set up: no paid claim, no start, no provider. The
    // return still runs the finally, which cleans up.
    if (abortController.signal.aborted) return stoppedBeforeLaunch();
    if ((await options.beforeChildRun?.(execution)) === false) {
      throw new Error("Agent call execution was not authorized");
    }
    if (abortController.signal.aborted) return stoppedBeforeLaunch();
    childAuth =
      (await options.resolveChildProviderAuth?.({ ...execution, sandbox: options.sandbox ?? null, abortController })) ??
      null;
    // The person's own proxy pays this child, so Studio's balance bounds nothing (as for a root turn).
    if (childAuth) maxBudgetUsd = undefined;
    else linkAbort(call?.studioBalanceExhausted, abortController);
    if (abortController.signal.aborted) return stoppedBeforeLaunch();
    attemptedExecution = true;
    const childPrompt = withChildLocationNote(input.prompt, {
      callerCwd: options.cwd,
      childCwd,
      callerPrivateRoots: callerPrivateRoots(options.filesystemPolicy),
    });
    // Measured only for a host that takes it.
    if (options.onChildUnreportedUsage) state.transcript = createChildTranscriptSizes(childPrompt);
    options.onEvent?.({
      type: "subagent.started",
      agentName,
      subagentId: input.occurrenceId,
      model: provider.id === "cursor" ? requestedModel : (state.model ?? selectedModel),
      ...(provider.id === "cursor" ? { executionProvider: provider.id, executionModel: selectedModel } : {}),
    });
    run = provider.run({
      providerSessionId: null,
      cwd: childCwd,
      chatContextRoot: input.isolateWorkspace
        ? (workspace?.chatContextRoot ?? resolveChildChatContextRoot(options.cwd, options.chatContextRoot, childCwd))
        : (sharedRoots?.chatContextRoot ?? null),
      prompt: childPrompt,
      abortSignal: abortController.signal,
      model: providerModel,
      // The tier the child runs at, after the route chose its model: the trial's
      // policy is applied to the model that is actually sent to the provider.
      reasoningEffort: fitDerivedEffortToTrial(options.trialModelPolicy ?? null, providerModel, requestedEffort),
      maxBudgetUsd,
      allowedTools: allowedToolsForMode(input.mode),
      permissionMode: input.mode === "workspace_write" ? "acceptEdits" : "plan",
      sandboxMode: sandboxModeForAgentCall(input.mode),
      sandbox: options.sandbox ?? null,
      ...(options.sandboxProxyToken !== undefined ? { sandboxProxyToken: options.sandboxProxyToken } : {}),
      ...(options.sandboxProxyTokens !== undefined
        ? { sandboxProxyTokens: withoutStudioToolsToken(options.sandboxProxyTokens) }
        : {}),
      skills: input.skills,
      filesystemPolicy: childFilesystemPolicy,
      ...(childAuth ? { providerAuth: childAuth.providerAuth } : {}),
    });

    // Every stop path goes through one interrupt whose settlement is awaited
    // before the runner returns: the adapter's bounded TERM/KILL sequence must
    // confirm the process is gone, not be fired and forgotten.
    const startedRun = run;
    const stopChild = (): Promise<void> => {
      stopRequestedAt ??= Date.now();
      interrupting ??= startedRun.interrupt().catch((error: unknown) => {
        log.warn("sub-agent interrupt failed", { occurrence_id: input.occurrenceId, error: formatErrorChain(error) });
      });
      return interrupting;
    };
    if (input.timeoutMs !== undefined && input.timeoutMs > 0) {
      timeout = setTimeout(() => {
        timedOut = true;
        abortController.abort();
        void stopChild();
      }, input.timeoutMs);
      timeout.unref?.();
    }
    if (abortController.signal.aborted) {
      await stopChild();
    }
    abortController.signal.addEventListener("abort", () => void stopChild(), { once: true });

    // After a stop the child keeps draining (bounded) so the usage it reports on
    // the way out is billed under its own key rather than lost.
    const drainExpired = new Promise<"drain_expired">((resolve) => {
      const arm = () => {
        drainTimer = setTimeout(() => resolve("drain_expired"), CHILD_STOP_DRAIN_MS);
        drainTimer.unref?.();
      };
      if (abortController.signal.aborted) arm();
      else abortController.signal.addEventListener("abort", arm, { once: true });
    });
    const iterator = run.events[Symbol.asyncIterator]();
    for (;;) {
      const step = await Promise.race([iterator.next(), drainExpired]);
      if (step === "drain_expired") {
        void iterator.return?.()?.catch(() => undefined);
        break;
      }
      if (step.done) break;
      const event = childAuth ? await sanitizePersonalProviderEvent(step.value, childAuth.providerAuth) : step.value;
      if (event.type === "file_write" && !event.deletedAt && !input.isolateWorkspace) {
        options.onSharedWorkspaceWrite?.(event.path);
      }
      if (state.transcript) observeChildTranscriptEvent(state.transcript, event);
      const usageChanged = consumeChildEvent(event, input.occurrenceId, state, options.onEvent);
      if (usageChanged && hasUsage(state.usage)) {
        await options.onChildUsageDelta?.(
          buildChildUsage(input.occurrenceId, input.billingOccurrenceKey, provider.id, state),
        );
      }
      // Only Claude's SDK takes `maxBudgetUsd` itself; every other provider is
      // held to the child's ceiling here, from the spend its stream reports.
      if (
        maxBudgetUsd !== undefined &&
        state.budgetPaused !== true &&
        childSpendUsd(provider.id, state) >= maxBudgetUsd
      ) {
        state.budgetPaused = true;
        spendLimitMessage = childSpendLimitMessage(maxBudgetUsd);
        abortController.abort();
      }
    }
  } catch (err) {
    // Stopping a run its provider already finished can raise; that is the stop's, not the answer's.
    if (!(state.completed && abortController.signal.aborted)) {
      const error = redactCustomProxyError(err, childAuth?.providerAuth);
      state.errorMessage = error instanceof Error ? error.message : String(error);
    }
  } finally {
    if (timeout) clearTimeout(timeout);
    if (drainTimer) clearTimeout(drainTimer);
    // What the child actually changed in the shared tree, shell writes included,
    // scanned first so the changes reach the parent turn's manifest (its sync
    // attributes them) and the result before anything slow.
    let changed: string[] = [];
    if (sharedRoots) {
      const scanned = await stopDeadline.within(
        sharedRoots.changedFiles().catch((error: unknown) => {
          log.warn("sub-agent change scan failed", {
            occurrence_id: input.occurrenceId,
            error: formatErrorChain(error),
          });
          return [] as string[];
        }),
      );
      if (scanned === STOP_DEADLINE_REACHED) {
        log.warn("sub-agent change scan passed the stop deadline", { occurrence_id: input.occurrenceId });
      } else {
        changed = scanned;
      }
      for (const path of changed) {
        state.dirtyFiles.add(path);
        options.onSharedWorkspaceWrite?.(path);
      }
    }
    if (interrupting) {
      await stopDeadline.within(awaitChildStopped(interrupting, input.occurrenceId, stopRequestedAt ?? Date.now()));
    }
    const roots = sharedRoots;
    const auth = childAuth;
    // The proxy's kill switch stops the child with its own reason: the result and
    // the account's status say so, as a root turn's do, instead of a bare stop.
    const killReason = auth ? abortController.signal.reason : null;
    const killedBy = killReason instanceof ProviderSubscriptionTurnError && !state.completed ? killReason : null;
    if (killedBy) state.errorMessage = killedBy.message;
    let authClosed = auth === null;
    const settle = async (): Promise<void> => {
      // The child's proxy turn closes first, like a root's, under the same stop deadline as the rest.
      if (auth) {
        await auth
          .finalize({
            successful: state.completed === true,
            errorMessage: state.errorMessage ?? null,
            ...(killedBy ? { errorCode: killedBy.code } : {}),
          })
          .catch((error: unknown) => {
            log.warn("sub-agent provider auth finalize failed", {
              occurrence_id: input.occurrenceId,
              error: formatErrorChain(error),
            });
          });
        authClosed = true;
      }
      if (roots) {
        await roots.handBack(changed).catch((error: unknown) => {
          log.warn("sub-agent ownership hand-back failed", {
            occurrence_id: input.occurrenceId,
            error: formatErrorChain(error),
          });
        });
      }
      if (workspace) await workspace.cleanup().catch(() => undefined);
      if (roots) await roots.cleanup().catch(() => undefined);
    };
    // Cleanup still running at the deadline is not abandoned: it finishes in the background.
    if ((await stopDeadline.within(settle())) === STOP_DEADLINE_REACHED) {
      if (!authClosed) auth?.abandon();
      log.warn("sub-agent cleanup passed the stop deadline; finishing in the background", {
        occurrence_id: input.occurrenceId,
      });
    }
    stopDeadline.clear();
  }

  // A child that finished on the usage that crossed its ceiling delivered its whole answer.
  if (spendLimitMessage && !state.completed) state.errorMessage = spendLimitMessage;
  const status = resultStatus({
    completed: state.completed === true,
    timedOut,
    aborted:
      (options.abortSignal?.aborted ?? false) ||
      (callAbortSignal?.aborted ?? false) ||
      (!childAuth && (call?.studioBalanceExhausted?.aborted ?? false)) ||
      state.budgetPaused === true,
    errorMessage: state.errorMessage,
  });

  // A stop is not a failure: the adapter's "ended without a final response" (or
  // any error it raised while being interrupted) is not shown, and is not a
  // provider-health observation.
  const stopped = status === "interrupted" && state.budgetPaused !== true;
  if (stopped) state.errorMessage = CHILD_STOPPED_MESSAGE;
  // Studio's own provider account refused this Studio-paid child for money. The
  // person (sub-agent card) and the parent agent (tool result) read Studio's
  // copy, not the provider's "Credit balance is too low", and Studio hears of it.
  if (
    !stopped &&
    state.errorMessage !== undefined &&
    studioProviderBillingRefusal(childAuth?.providerAuth.source, state.errorMessage, {
      provider: provider.id,
      model: state.model ?? selectedModel ?? null,
      session_id: null,
      occurrence_id: input.occurrenceId,
    })
  ) {
    state.errorMessage = STUDIO_PROVIDER_UNAVAILABLE_PUBLIC_MESSAGE;
  }
  if (status !== "completed") {
    options.onEvent?.({
      type: "subagent.errored",
      agentName,
      subagentId: input.occurrenceId,
      message: state.errorMessage ?? agentCallStatusMessage(status),
      model: provider.id === "cursor" ? requestedModel : (state.model ?? selectedModel),
      ...(provider.id === "cursor"
        ? { executionProvider: provider.id, executionModel: state.model ?? selectedModel }
        : {}),
    });
  } else {
    options.onEvent?.({
      type: "subagent.completed",
      agentName,
      subagentId: input.occurrenceId,
      model: provider.id === "cursor" ? requestedModel : (state.model ?? selectedModel),
      ...(provider.id === "cursor"
        ? { executionProvider: provider.id, executionModel: state.model ?? selectedModel }
        : {}),
    });
  }
  if (hasUsage(state.usage)) {
    await options.onChildUsage?.(buildChildUsage(input.occurrenceId, input.billingOccurrenceKey, provider.id, state));
  } else if (attemptedExecution && state.transcript) {
    await options.onChildUnreportedUsage?.({
      occurrenceId: input.occurrenceId,
      ...(input.billingOccurrenceKey !== undefined ? { billingOccurrenceKey: input.billingOccurrenceKey } : {}),
      provider: provider.id,
      model: state.model ?? selectedModel ?? null,
      transcript: state.transcript,
    });
  }
  // A stop says nothing about the provider's health either way: recording one
  // (even a clean one) would lift a Cursor cooldown a real failure started.
  if (attemptedExecution && !stopped) {
    try {
      await options.onChildProviderObservation?.({
        occurrenceId: input.occurrenceId,
        ...(input.billingOccurrenceKey !== undefined ? { billingOccurrenceKey: input.billingOccurrenceKey } : {}),
        provider: provider.id,
        model: state.model ?? selectedModel ?? null,
        operationalFailureKind: state.operationalFailureKind ?? null,
      });
    } catch (error) {
      log.warn("agent child provider observation failed", {
        occurrence_id: input.occurrenceId,
        provider: provider.id,
        error: formatErrorChain(error),
      });
    }
  }
  const ranModel = state.model ?? selectedModel;
  return {
    occurrenceId: input.occurrenceId,
    provider: provider.id,
    ...(ranModel ? { model: ranModel } : {}),
    status,
    text: state.text.join("\n\n").trim(),
    ...(state.text.length > 0 ? { finalText: state.text[state.text.length - 1] } : {}),
    ...(state.transcriptRef ? { transcriptRef: state.transcriptRef } : {}),
    ...(hasUsage(state.usage) ? { usage: state.usage } : {}),
    ...(state.errorMessage ? { errorMessage: state.errorMessage } : {}),
    ...(state.dirtyFiles.size > 0 ? { dirtyFiles: [...state.dirtyFiles] } : {}),
  };
}

/**
 * A child stopped before its provider started: while it waited for the
 * shared-tree writer lock, or while it was set up. It never ran, but its start
 * was already announced to the caller, so it ends the way a child stopped
 * mid-run does — a `subagent.errored` with `CHILD_STOPPED_MESSAGE`, which the
 * chat shows as that sub-agent's "stopped" card — instead of vanishing.
 */
function childStoppedBeforeLaunch(
  occurrenceId: string,
  provider: AgentProviderId,
  onEvent: AgentCallRunnerOptions["onEvent"],
  lifecycle: { agentName: string; model?: string; executionProvider?: AgentProviderId; executionModel?: string },
): AgentCallResult {
  onEvent?.({
    type: "subagent.errored",
    agentName: lifecycle.agentName,
    subagentId: occurrenceId,
    message: CHILD_STOPPED_MESSAGE,
    ...(lifecycle.model ? { model: lifecycle.model } : {}),
    ...(lifecycle.executionProvider ? { executionProvider: lifecycle.executionProvider } : {}),
    ...(lifecycle.executionModel ? { executionModel: lifecycle.executionModel } : {}),
  });
  return { occurrenceId, provider, status: "interrupted", text: "", errorMessage: CHILD_STOPPED_MESSAGE };
}

function resolveChildChatContextRoot(
  parentCwd: string,
  parentChatContextRoot: string | null | undefined,
  childCwd: string,
): string | null | undefined {
  if (parentChatContextRoot == null || childCwd === parentCwd) return parentChatContextRoot;
  const contextRelativePath = relative(parentCwd, parentChatContextRoot);
  const segments = contextRelativePath.split(/[\\/]/);
  if (
    !contextRelativePath ||
    isAbsolute(contextRelativePath) ||
    contextRelativePath.startsWith("..") ||
    segments.length !== 2 ||
    segments[0] !== ".context" ||
    !segments[1]
  ) {
    throw new Error("chat context root is outside the parent workspace");
  }
  return join(childCwd, contextRelativePath);
}

const AGENT_DISPLAY_NAMES = {
  claude: "Claude",
  codex: "Codex",
  cursor: "Cursor",
  opencode: "OpenCode",
} as const satisfies Record<AgentProviderId, string>;

function agentCallStatusMessage(status: AgentCallResult["status"]): string {
  if (status === "timed_out") return "Agent call timed out";
  if (status === "interrupted") return "Agent call was interrupted";
  if (status === "failed") return "Agent call failed";
  return "Agent call completed";
}

interface ResultState {
  text: string[];
  transcriptRef?: string;
  model?: string;
  usage: NonNullable<AgentCallResult["usage"]>;
  usageAccumulator: UsageAccumulator;
  /** The child's own transcript by size, for an estimate when its provider reports no usage. */
  transcript: TurnTranscriptSizes | null;
  errorMessage?: string;
  /**
   * The provider reported a successful finish: the whole answer arrived. A
   * stop that lands after it — Cursor reports its final usage just before its
   * finish, and that usage can pause the parent turn — does not cut it off.
   */
  completed?: boolean;
  budgetPaused?: boolean;
  operationalFailureKind?: ProviderOperationalFailureKind;
  dirtyFiles: Set<string>;
  /** Paths of the child's write tools still waiting for their result. */
  pendingWrites: Map<string, string>;
  /** The child works in an isolated throwaway copy, not in the chat's own project folder. */
  isolatedWorkspace: boolean;
}

function consumeChildEvent(
  event: NormalizedEvent,
  occurrenceId: string,
  state: ResultState,
  onEvent: AgentCallRunnerOptions["onEvent"],
): boolean {
  switch (event.type) {
    case "session.started":
      state.transcriptRef = event.providerSessionId ?? state.transcriptRef;
      state.model = event.model ?? state.model;
      return false;
    case "session.completed":
      state.model = event.model ?? state.model;
      state.completed = true;
      resolveChildUsage(state, event.usage, event.costUsd);
      return false;
    case "session.budget_exceeded":
      state.model = event.model ?? state.model;
      state.budgetPaused = true;
      resolveChildUsage(state, event.usage, event.costUsd);
      return true;
    case "session.error":
      state.model = event.model ?? state.model;
      state.errorMessage = event.message;
      state.operationalFailureKind = event.operationalFailureKind ?? state.operationalFailureKind;
      resolveChildUsage(state, event.usage, event.costUsd);
      return false;
    case "provider.notice":
      state.model = event.model ?? state.model;
      onEvent?.({ ...event, subagentId: occurrenceId });
      return false;
    case "usage.delta":
      state.model = event.model ?? state.model;
      return mergeUsageDelta(state, event.usage, event.costUsd, event.usageDeltaId);
    case "context.observed":
      // A Fusion child's context is its own throwaway window, never the parent's.
      return false;
    case "provider.usage_windows":
      // The root turn's own report is what Agent Settings shows for the account.
      return false;
    case "message.delta":
      // Fusion children keep partial text transient and local to their own
      // provider stream. Their final whole message is forwarded with the child
      // occurrence id, so leaking token deltas into the root overlay would
      // misattribute child output and duplicate it at settlement.
      return false;
    case "message":
      state.model = event.model ?? state.model;
      if (event.role === "assistant" && event.text.trim()) state.text.push(event.text.trim());
      onEvent?.({ ...event, subagentId: occurrenceId });
      return false;
    case "tool_use": {
      const write = workspaceMutationPathFromToolUse(event.toolName, event.input);
      if (write) state.pendingWrites.set(event.toolUseId, write);
      onEvent?.({ ...event, subagentId: occurrenceId });
      return false;
    }
    case "tool_result": {
      const write = state.pendingWrites.get(event.toolUseId);
      state.pendingWrites.delete(event.toolUseId);
      if (write && !event.isError) state.dirtyFiles.add(write);
      onEvent?.({
        ...event,
        subagentId: occurrenceId,
        ...(state.isolatedWorkspace ? { isolatedWorkspace: true } : {}),
      });
      return false;
    }
    case "thinking":
      onEvent?.({ ...event, subagentId: occurrenceId });
      return false;
    case "file_write": {
      state.dirtyFiles.add(event.path);
      onEvent?.(withSubagentId(event, occurrenceId, state.isolatedWorkspace));
      return false;
    }
    case "model_fallback":
      state.model = event.fallbackModel;
      onEvent?.({ ...event, subagentId: occurrenceId });
      return false;
    case "tool_summary":
    case "subagent.started":
    case "subagent.completed":
    case "subagent.errored":
    case "session.status":
    case "progress":
      onEvent?.(event);
      return false;
  }
}

function mergeUsageDelta(
  state: ResultState,
  usage: TokenUsage | undefined,
  costUsd: number | undefined,
  usageDeltaId: string | undefined,
): boolean {
  if (!usage) return false;
  const delta = appendUsageDelta(state.usageAccumulator, usage, costUsd, usageDeltaId);
  if (!delta.accepted) return false;
  state.usage = resolveUsage(state.usageAccumulator, undefined, undefined, {
    includeZeroFields: false,
    compareReasoningTokens: true,
  });
  return true;
}

function resolveChildUsage(state: ResultState, usage: TokenUsage | undefined, costUsd: number | undefined): void {
  state.usage = resolveUsage(state.usageAccumulator, usage, costUsd, {
    includeZeroFields: false,
    compareReasoningTokens: true,
  });
}

/**
 * A child's spend so far, priced the way it is billed (`cursor-fusion-worker.ts`):
 * a Cursor child at the table price of its tokens, any other at the larger of
 * its reported cost and the table price.
 */
function childSpendUsd(provider: AgentProviderId, state: ResultState): number {
  const tableUsd = estimateTurnTokenCostUsd(state.model ?? provider, {
    inputTokens: state.usage.inputTokens ?? 0,
    outputTokens: state.usage.outputTokens ?? 0,
    cacheCreationInputTokens: state.usage.cacheCreationInputTokens ?? 0,
    cacheReadInputTokens: state.usage.cacheReadInputTokens ?? 0,
  });
  return provider === "cursor" ? tableUsd : Math.max(tableUsd, state.usage.costUsd ?? 0);
}

function hasUsage(usage: AgentCallResult["usage"]): usage is NonNullable<AgentCallResult["usage"]> {
  return (
    usage?.inputTokens !== undefined ||
    usage?.outputTokens !== undefined ||
    usage?.cacheReadInputTokens !== undefined ||
    usage?.cacheCreationInputTokens !== undefined ||
    usage?.reasoningTokens !== undefined ||
    usage?.costUsd !== undefined
  );
}

function buildChildUsage(
  occurrenceId: string,
  billingOccurrenceKey: string | undefined,
  provider: AgentProviderId,
  state: ResultState,
): AgentCallChildUsage {
  return {
    occurrenceId,
    ...(billingOccurrenceKey !== undefined ? { billingOccurrenceKey } : {}),
    provider,
    model: state.model ?? null,
    ...(state.usage.inputTokens !== undefined ? { inputTokens: state.usage.inputTokens } : {}),
    ...(state.usage.outputTokens !== undefined ? { outputTokens: state.usage.outputTokens } : {}),
    ...(state.usage.cacheReadInputTokens !== undefined
      ? { cacheReadInputTokens: state.usage.cacheReadInputTokens }
      : {}),
    ...(state.usage.cacheCreationInputTokens !== undefined
      ? { cacheCreationInputTokens: state.usage.cacheCreationInputTokens }
      : {}),
    ...(state.usage.reasoningTokens !== undefined ? { reasoningTokens: state.usage.reasoningTokens } : {}),
    ...(state.usage.costUsd !== undefined ? { costUsd: state.usage.costUsd } : {}),
  };
}

function resultStatus(input: {
  completed: boolean;
  timedOut: boolean;
  aborted: boolean;
  errorMessage?: string;
}): AgentCallResult["status"] {
  // A run the provider finished is complete whatever stopped it afterwards; a
  // run stopped before its finish is not, however much text it streamed. A
  // provider error it reported still fails it.
  if (input.timedOut && !input.completed) return "timed_out";
  if (input.aborted && !input.completed) return "interrupted";
  if (input.errorMessage) return "failed";
  return "completed";
}

function linkAbort(parent: AbortSignal | undefined, child: AbortController): void {
  if (!parent) return;
  if (parent.aborted) {
    child.abort();
    return;
  }
  parent.addEventListener("abort", () => child.abort(), { once: true });
}

function allowedToolsForMode(mode: ReturnType<typeof createAgentCallInput>["mode"]): string[] {
  const readOnly = ["Read", "Glob", "Grep", "WebSearch", "WebFetch", "TaskCreate", "TaskUpdate", "TaskGet", "TaskList"];
  if (mode === "read_only") return readOnly;
  return [...readOnly, "Write", "Edit", "Bash"];
}

function sandboxModeForAgentCall(mode: ReturnType<typeof createAgentCallInput>["mode"]): AgentSandboxMode {
  return mode === "read_only" ? "read-only" : "workspace-write";
}

/**
 * A child never holds a Studio tools credential: the broker accepts only that
 * audience, so without it a child cannot reach `run_agent` (or any Studio tool)
 * even through the network. Depth 1 is enforced by what the child is given.
 */
function withoutStudioToolsToken(tokens: RuntimeProxyTokens): RuntimeProxyTokens {
  const { studioTools: _studioTools, ...rest } = tokens;
  return rest;
}

function withSubagentId(event: FileWritePayload, subagentId: string, isolatedWorkspace: boolean): FileWritePayload {
  return { ...event, subagentId, ...(isolatedWorkspace ? { isolatedWorkspace: true } : {}) };
}

/** Resolves true once `previous` settles, or false as soon as `signal` aborts. */
async function acquiredUnlessStopped(previous: Promise<void>, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false;
  let listener: (() => void) | undefined;
  const stopped = new Promise<false>((resolve) => {
    listener = () => resolve(false);
    signal.addEventListener("abort", listener, { once: true });
  });
  try {
    return await Promise.race([previous.then(() => true as const), stopped]);
  } finally {
    if (listener) signal.removeEventListener("abort", listener);
  }
}

/**
 * Writers in the shared tree run one at a time, in call order. A writer
 * stopped while it queues never runs `fn`: it answers `stopped()` at once, and
 * its place frees only after the writer ahead, so the order of the rest holds.
 * Whatever happens after a writer takes its place (an observer that throws
 * included) frees it.
 */
class WriterLock {
  private tail: Promise<void> = Promise.resolve();
  /** Writers running or queued. */
  private holders = 0;

  async runExclusive<T>(
    fn: () => Promise<T>,
    wait: { signal: AbortSignal; onQueue: (state: AgentCallWriterQueueState) => void; stopped: () => T },
  ): Promise<T> {
    const previous = this.tail;
    const queued = this.holders > 0;
    this.holders += 1;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = () => {
        this.holders -= 1;
        resolve();
      };
    });
    // An observer only hears the queue; it can never hold the lock.
    const tell = (state: AgentCallWriterQueueState): void => {
      try {
        wait.onQueue(state);
      } catch (error) {
        log.warn("writer queue observer failed", { state, error: formatErrorChain(error) });
      }
    };
    let acquired = false;
    try {
      if (queued) {
        tell("queued");
        acquired = await acquiredUnlessStopped(previous, wait.signal);
        if (!acquired) return wait.stopped();
        tell("acquired");
      } else {
        await previous;
        acquired = true;
      }
      return await fn();
    } finally {
      if (acquired) release();
      else void previous.then(release);
    }
  }
}
