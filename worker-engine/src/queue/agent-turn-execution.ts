import { randomUUID } from "node:crypto";
import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import { type RunAgentTurnInput, type RunAgentTurnResult, runAgentTurn } from "@/agent/loop.ts";
import { markPersonalConnectionUse, type PersonalConnectionPolicy } from "@/agent/personal-connection-use.ts";
import {
  isProviderRequestTooLargeMessage,
  PROVIDER_REQUEST_TOO_LARGE_HINT,
} from "@/agent/provider-auth/failure-classifier.ts";
import { PROVIDER_CONNECTION_LOST_PUBLIC_MESSAGE } from "@/agent/public-agent-envelope.ts";
import type { AgentSessionStore } from "@/agent/session.ts";
import { isStaleSessionError } from "@/agent/stale-session-context.ts";
import type { TurnTouchedFile } from "@/agent/turn-touched-files.ts";
import {
  PERSONAL_PROVIDER_AUTH_SOURCES,
  PROVIDER_SUBSCRIPTION_ERROR_COPY,
  type ProviderAuthSource,
  ProviderSubscriptionErrorCode,
} from "@/integrations/provider-subscription-contract.ts";
import type { ProviderAuthSelectionRow } from "@/integrations/provider-subscription-store.ts";
import {
  createMcpConnectorCallExtractor,
  type ExtractedConnectorCall,
} from "@/monitoring/mcp-connector-call-extractor.ts";
import {
  createMcpGeneratedVideoExtractor,
  type ExtractedGeneratedVideo,
} from "@/monitoring/mcp-generated-video-extractor.ts";
import {
  createMcpUsageExtractor,
  createMcpVideoFailureExtractor,
  type ExtractedUsage,
  type ExtractedVideoFailure,
} from "@/monitoring/mcp-usage-extractor.ts";
import type { RUNTIME_PROVIDER_CLOUD_RUNNER } from "@/runtime/runtime-wire.ts";
import { awaitWithAbortSignal } from "@/sandbox/backend.ts";
import type { Logger } from "@/shared/logger.ts";
import { type AgentEventEnvelope, PROVIDER_AUTH_PROVENANCE_FIELD_NAMES } from "@/shared/types/events.ts";
import { createAppActionResultObserver } from "./brokered-media-settlement.ts";
import {
  classifyProviderDropContinuation,
  isProviderDropErrorEnvelope,
  PROVIDER_DROP_MAX_CONTINUATIONS,
  providerDropContinuationDelayMs,
} from "./provider-drop-continuation.ts";
import {
  classifySandboxStreamRecovery,
  isSafeSandboxRecoveryEvent,
  isVanishedSandboxErrorMirror,
  SANDBOX_STREAM_RECOVERY_REASONS,
  type SandboxStreamRecoveryReason,
} from "./sandbox-stream-recovery.ts";

const IMAGE_GEN_FALLBACK_USD = Number(process.env.IMAGE_GEN_FALLBACK_USD ?? "0.1");
const VIDEO_GEN_FALLBACK_USD = Number(process.env.VIDEO_GEN_FALLBACK_USD ?? "1");

export interface AgentTurnExecutionAttempt extends Awaited<RunAgentTurnResult["done"]> {
  streamErr: unknown;
  sawPersistedFailureEvent: boolean;
  unsafeRecoveryEventObserved: boolean;
  /** This attempt durably stored a completed assistant reply before settlement/pull. */
  providerReplyCommitted: boolean;
  /**
   * The provider refused the turn's request as too large and its session was
   * dropped: the worker must not persist `providerSessionId` back. The id itself
   * stays, because this turn's cumulative usage is keyed to it.
   */
  providerSessionDropped: boolean;
}

export type SandboxRecoveryBuildContext =
  | { kind: "sandbox_recovery"; messages: readonly AgentEventEnvelope[] }
  /** The same provider session resumes after its run dropped; see provider-drop-continuation.ts. */
  | { kind: "provider_continuation" };

/** One attempt plus the drop error it held back while a continuation was still possible. */
type HeldAttempt = AgentTurnExecutionAttempt & {
  heldDropError: AgentEventEnvelope | null;
  /** Assistant replies this attempt streamed but did not make durable. */
  uncommittedAssistantMessages: readonly AgentEventEnvelope[];
  /** The provider refused this attempt's request as too large; see `dropOversizedProviderSession`. */
  providerRequestTooLarge: boolean;
};

export interface SandboxRecoveryTelemetry {
  event: "sandbox_turn_recovery";
  decision: "replaced" | "blocked" | "failed";
  reason: SandboxStreamRecoveryReason | "sandbox_present" | "admission_check_failed" | "replacement_failed";
  recovery_attempt: 0 | 1;
}

export interface ExecuteAgentTurnInput {
  sessionId: string;
  provider: string;
  initialSdkSessionId: string | null;
  staleProviderSessionId: string | null;
  buildTurnInput(
    sdkSessionId: string | null,
    startSeq: number,
    recovery?: SandboxRecoveryBuildContext,
  ): RunAgentTurnInput;
  store: Pick<AgentSessionStore, "latestSeq" | "appendMessage" | "updateProviderSessionId" | "loadMessages">;
  /** A sequence number kept for a row written beside the turn (an Instant Read note); the turn's rows start after it. */
  seqFloor?: number;
  bus: Pick<ChatEventBus, "publish">;
  providerAuthSelection: ProviderAuthSelectionRow | null;
  /** Marks calls that use the author's own credentials in a shared chat; null when nothing needs marking. */
  personalConnection?: PersonalConnectionPolicy | null;
  log: Pick<Logger, "warn">;
  observeEvent(env: AgentEventEnvelope): void;
  onVideoFailure(failure: ExtractedVideoFailure): void;
  onMediaUsage(usage: ExtractedUsage): void;
  /** An `apps_run` result was persisted: settle the session's ledger now. */
  onAppActionResult?(): void;
  /** Receives each settled installed-connector MCP call observed in the turn. */
  onConnectorCall(call: ExtractedConnectorCall): void;
  /**
   * Receives each video the imagegen MCP server reported producing. The tool
   * cannot name the chat it generated for, so the worker registers the file
   * card against the ordering chat once the workspace has settled.
   */
  onGeneratedVideo(video: ExtractedGeneratedVideo): void;
  /**
   * Atomically makes the terminal provider reply durable with one settlement
   * receipt after internal stale-session or vanished-sandbox recovery. Touched
   * files accumulate across those attempts while terminal mode/messages come
   * from the last started attempt. The worker supplies this only on the
   * production turn path; focused execution tests retain direct persistence.
   */
  commitCompletedAssistantMessages?(
    messages: readonly AgentEventEnvelope[],
    touchedFiles: readonly TurnTouchedFile[],
    mode: "successful" | "failed",
    boundary: "terminal_return" | "recovery_failure_exit",
  ): Promise<void>;
  run?: (input: RunAgentTurnInput) => RunAgentTurnResult;
  /**
   * Fires immediately before each attempt hands the turn to the provider
   * runner. A Stop or store failure before that point leaves the provider
   * untouched, which is the fact the caller's pre-turn cleanup keys on.
   */
  onProviderRunStarting?(): void;
  signal: AbortSignal;
  /**
   * Present on the sandbox turn path: a provider run that drops mid-turn is
   * resumed in its own session, up to 10 times, 30-60 s apart. `sleep` and
   * `random` are test seams.
   */
  providerContinuation?: {
    /**
     * Kill every process the chat still runs and confirm it, so a resumed CLI
     * never joins one that is still alive. A rejection ends the continuation.
     */
    endDroppedRun(): Promise<void>;
    sleep?(ms: number, signal: AbortSignal): Promise<void>;
    random?(): number;
  };
  sandboxRecovery?: {
    runtime: "host" | "vercel" | "digitalocean" | typeof RUNTIME_PROVIDER_CLOUD_RUNNER;
    authSource: ProviderAuthSource | null;
    providerAdmissionState(): Promise<"absent" | "present">;
    replaceVanished(input: {
      providerSessionId: string;
      signal: AbortSignal;
    }): Promise<"replaced" | "sandbox_present" | "provider_admitted" | "already_claimed">;
    onTelemetry?(telemetry: SandboxRecoveryTelemetry): void;
  };
}

/**
 * Adds safe personal-provider provenance to a terminal provider failure before
 * it reaches durable storage or the best-effort event bus. Studio failures keep
 * their original envelope and are never attributed to a personal account.
 * Only the personal sources (`PERSONAL_PROVIDER_AUTH_SOURCES`) are attributed,
 * so a new source stays unattributed until it is added there.
 * Without the provider the transcript cannot name the failure at all.
 *
 * One Studio selection is named too: a turn refused because the owner's own
 * connection lacks the acknowledgement its placement requires. Its row is
 * Studio's (no personal account was selected), but the card is about the
 * owner's account, so it gets the provider and root message and no
 * `auth_source`: the turn ran on nothing and must not read as Studio-funded.
 */
export function bindProviderAuthTerminalFailure(
  env: AgentEventEnvelope,
  selection: ProviderAuthSelectionRow | null,
): AgentEventEnvelope {
  if (
    !selection ||
    env.message_type !== "lifecycle" ||
    env.content.type !== "lifecycle" ||
    env.content.status !== "error" ||
    !Object.hasOwn(PROVIDER_SUBSCRIPTION_ERROR_COPY, env.content.error_code ?? "")
  ) {
    return env;
  }
  const personal = (PERSONAL_PROVIDER_AUTH_SOURCES as readonly string[]).includes(selection.auth_source);
  const refusedForTerms =
    selection.selection_reason === "risk_ack_required" &&
    env.content.error_code === ProviderSubscriptionErrorCode.RiskAckRequired;
  if (!personal && !refusedForTerms) return env;
  return {
    ...env,
    content: {
      ...env.content,
      ...(personal ? { [PROVIDER_AUTH_PROVENANCE_FIELD_NAMES.authSource]: selection.auth_source } : {}),
      [PROVIDER_AUTH_PROVENANCE_FIELD_NAMES.provider]: selection.provider,
    },
    parent_id: selection.message_id,
  };
}

/**
 * Whether the turn already carries its own user-visible failure explanation.
 * The worker uses this to avoid appending a duplicate error envelope, so only
 * a surfaced `error` envelope qualifies. A failed tool call or subagent is
 * routine mid-turn detail the agent usually recovers from — counting those
 * suppressed the real settlement failure and left the turn ending in `error`
 * with nothing in the transcript explaining why.
 */
function isPersistedFailureEvent(env: AgentEventEnvelope): boolean {
  return env.message_type === "error";
}

function isTransientPersonalCodexContention(
  env: AgentEventEnvelope,
  selection: ProviderAuthSelectionRow | null,
): boolean {
  return (
    selection?.auth_source === "user_subscription" &&
    selection.provider === "codex" &&
    env.message_type === "error" &&
    env.content.type === "error" &&
    env.content.message === PROVIDER_SUBSCRIPTION_ERROR_COPY[ProviderSubscriptionErrorCode.AccountInUse]
  );
}

/**
 * Executes one prepared provider attempt, preserving the worker's durable
 * event-before-publication contract, then performs the one permitted stale
 * provider-session recovery. Runtime acquisition, provider auth, and final
 * status/billing settlement remain owned by the caller.
 */
export async function executeAgentTurn(input: ExecuteAgentTurnInput): Promise<AgentTurnExecutionAttempt> {
  let runningLifecyclePersisted = false;
  const touchedFilesByPath = new Map<string, TurnTouchedFile>();
  let pendingProviderReplyCommit: {
    messages: readonly AgentEventEnvelope[];
    mode: "successful" | "failed";
  } | null = null;
  // The latest state per path wins; the bytes each write left and replaced
  // accumulate across attempts in order, since the Drive overwrite notice reads them.
  const retainTouchedFiles = (touchedFiles: readonly TurnTouchedFile[]): void => {
    for (const file of touchedFiles) {
      const prior = touchedFilesByPath.get(file.path);
      const priorWritten = prior?.writtenSha256 ?? [];
      const written = [...priorWritten, ...(file.writtenSha256 ?? [])];
      const replaced = [
        ...priorWritten.map((_, index) => prior?.replacedSha256?.[index] ?? null),
        ...(file.writtenSha256 ?? []).map((_, index) => file.replacedSha256?.[index] ?? null),
      ];
      touchedFilesByPath.set(file.path, {
        path: file.path,
        deleted: file.deleted,
        ...(file.kind ? { kind: file.kind } : {}),
        ...(written.length > 0 ? { writtenSha256: written } : {}),
        ...(replaced.some((sha) => sha !== null) ? { replacedSha256: replaced } : {}),
      });
    }
  };
  const retainedTouchedFiles = (): TurnTouchedFile[] =>
    [...touchedFilesByPath.values()].sort((left, right) => left.path.localeCompare(right.path));
  const commitTerminalProviderReply = async (
    attempt: AgentTurnExecutionAttempt,
    boundary: "terminal_return" | "recovery_failure_exit",
  ): Promise<AgentTurnExecutionAttempt> => {
    const touchedFiles = retainedTouchedFiles();
    let providerReplyCommitted = attempt.providerReplyCommitted;
    if (input.commitCompletedAssistantMessages && pendingProviderReplyCommit) {
      await input.commitCompletedAssistantMessages(
        pendingProviderReplyCommit.messages,
        touchedFiles,
        pendingProviderReplyCommit.mode,
        boundary,
      );
      providerReplyCommitted = true;
    }
    return { ...attempt, touchedFiles, providerReplyCommitted };
  };
  // Live delivery is best-effort: a missed event is replayed from the
  // transcript on reconnect, so a publish failure never fails the turn.
  const publishLive = (env: AgentEventEnvelope): void => {
    try {
      input.bus.publish(env);
    } catch (error) {
      input.log.warn("agent event publish failed", { session_id: input.sessionId, seq: env.seq, error: String(error) });
    }
  };
  // Stored first, shown second. A row shown before its insert resolves turns
  // a rejected insert into a bubble that is gone on reload, and an SSE that
  // subscribes in between replays only committed rows, so it never sees it.
  const persistAndPublish = async (env: AgentEventEnvelope): Promise<void> => {
    await input.store.appendMessage(env);
    publishLive(env);
  };
  // Assistant replies are published live but stored only at the end, so the
  // store's latest seq can lag what the chat already received, and the live
  // chat drops a repeated seq. Every row this turn writes starts above both.
  let highestSeq = 0;
  const nextSeq = async (): Promise<number> =>
    Math.max(await input.store.latestSeq(input.sessionId), highestSeq, input.seqFloor ?? 0) + 1;
  // Replies a dropped attempt streamed before it was resumed. They are part of
  // the answer the person watched arrive, so a resumed success keeps them.
  const carriedAssistantMessages: AgentEventEnvelope[] = [];
  const runOnce = async (sdkSessionId: string | null, recovery?: SandboxRecoveryBuildContext): Promise<HeldAttempt> => {
    input.signal.throwIfAborted();
    const startSeq = (await nextSeq()) - 1;
    input.signal.throwIfAborted();
    input.onProviderRunStarting?.();
    const turn = (input.run ?? runAgentTurn)(input.buildTurnInput(sdkSessionId, startSeq, recovery));
    // Each started provider attempt owns exactly one pending reply boundary.
    // A recovery attempt supersedes the prior attempt's mode/messages while
    // touched-file facts remain cumulative for the terminal receipt. Keep the
    // prior boundary if recovery aborts before the provider actually starts.
    pendingProviderReplyCommit = null;
    const usageExtractor = createMcpUsageExtractor({
      imageFallbackUsd: IMAGE_GEN_FALLBACK_USD,
      videoFallbackUsd: VIDEO_GEN_FALLBACK_USD,
    });
    const videoFailureExtractor = createMcpVideoFailureExtractor();
    const connectorCallExtractor = createMcpConnectorCallExtractor();
    const appActionResults = createAppActionResultObserver();
    const generatedVideoExtractor = createMcpGeneratedVideoExtractor();
    const deferredAssistantMessages: AgentEventEnvelope[] = [];
    // Every reply the person watched this turn's provider write, in order.
    const streamedAssistantMessages = () => [...carriedAssistantMessages, ...deferredAssistantMessages];
    let sawPersistedAssistantMessage = false;
    let streamErr: unknown = null;
    let sawPersistedFailureEvent = false;
    let unsafeRecoveryEventObserved = false;
    let heldDropError: AgentEventEnvelope | null = null;
    let providerRequestTooLarge = false;
    try {
      for await (const env of turn.events) {
        const persistedEnv = withRequestTooLargeHint(
          markPersonalConnectionUse(
            bindProviderAuthTerminalFailure(env, input.providerAuthSelection),
            input.personalConnection,
          ),
        );
        highestSeq = Math.max(highestSeq, persistedEnv.seq);
        providerRequestTooLarge ||= isRootRequestTooLargeError(persistedEnv);
        if (isTransientPersonalCodexContention(persistedEnv, input.providerAuthSelection)) continue;
        if (input.sandboxRecovery && isVanishedSandboxErrorMirror(persistedEnv)) continue;
        // Held, not shown: if this run is resumed the person never sees an
        // error card for it. `settleHeldDropError` persists it on give-up.
        if (input.providerContinuation && isProviderDropErrorEnvelope(persistedEnv)) {
          heldDropError = persistedEnv;
          continue;
        }
        const safeRecoveryEvent = isSafeSandboxRecoveryEvent(persistedEnv);
        unsafeRecoveryEventObserved ||= !safeRecoveryEvent;
        if (recovery && safeRecoveryEvent && runningLifecyclePersisted) continue;
        if (safeRecoveryEvent) runningLifecyclePersisted = true;
        input.observeEvent(persistedEnv);
        const deferAssistantMessage =
          input.commitCompletedAssistantMessages !== undefined &&
          persistedEnv.role === "assistant" &&
          persistedEnv.message_type === "message";
        if (deferAssistantMessage) {
          // Shown as it arrives; stored once, with the turn's receipt, at the
          // reply boundary (`commitTerminalProviderReply`).
          publishLive(persistedEnv);
          deferredAssistantMessages.push(persistedEnv);
          const videoFailure = videoFailureExtractor.observe(env);
          if (videoFailure) input.onVideoFailure(videoFailure);
          const connectorCall = connectorCallExtractor.observe(env);
          if (connectorCall) input.onConnectorCall(connectorCall);
          const deferredVideo = generatedVideoExtractor.observe(env);
          if (deferredVideo) input.onGeneratedVideo(deferredVideo);
          for (const usage of usageExtractor.observe(persistedEnv)) input.onMediaUsage(usage);
          continue;
        }
        await persistAndPublish(persistedEnv);
        if (persistedEnv.role === "assistant" && persistedEnv.message_type === "message") {
          sawPersistedAssistantMessage = true;
        }
        const videoFailure = videoFailureExtractor.observe(env);
        if (videoFailure) input.onVideoFailure(videoFailure);
        const connectorCall = connectorCallExtractor.observe(env);
        if (connectorCall) input.onConnectorCall(connectorCall);
        const generatedVideo = generatedVideoExtractor.observe(env);
        if (generatedVideo) input.onGeneratedVideo(generatedVideo);
        sawPersistedFailureEvent ||= isPersistedFailureEvent(persistedEnv);
        for (const usage of usageExtractor.observe(persistedEnv)) input.onMediaUsage(usage);
        if (appActionResults.observe(persistedEnv)) input.onAppActionResult?.();
      }
    } catch (error) {
      streamErr = error;
    }
    // `done` owns provider cleanup and must settle even when iteration failed.
    // A rejection is itself a post-start provider failure, not permission to
    // skip the durable turn boundary. We cannot recover the watcher's exact
    // touched-file list from a rejected promise, so seed a failed-mode receipt
    // atomically and let the worker's ordinary sandbox pull derive the exact
    // manifest before any provider/runtime state is released.
    let turnResult: Awaited<RunAgentTurnResult["done"]>;
    try {
      turnResult = await turn.done;
    } catch (error) {
      if (input.commitCompletedAssistantMessages) {
        pendingProviderReplyCommit = { messages: streamedAssistantMessages(), mode: "failed" };
      }
      return {
        streamErr,
        sawPersistedFailureEvent,
        unsafeRecoveryEventObserved,
        heldDropError,
        uncommittedAssistantMessages: deferredAssistantMessages,
        providerRequestTooLarge: providerRequestTooLarge || errorSaysRequestTooLarge(streamErr),
        providerReplyCommitted: false,
        providerSessionDropped: false,
        providerSessionId: null,
        sdkSessionId: null,
        error: error instanceof Error ? error : new Error(String(error)),
        usage: null,
        budgetPaused: false,
        settlement: {
          productOutcome: "failed",
          safetyGuardOutcome: input.signal.aborted ? "interrupted" : "clear",
          // `runAgentTurn` returns its `done` promise before the provider run is
          // launched, so a rejection here proves neither contact nor a started
          // run. Claiming either would be inventing evidence the tracker never
          // reported.
          providerOperational: { observed: false, runStarted: false, failureKind: null },
        },
        touchedFiles: [],
        // A rejected `done` never reported per-inference usage, so the turn's
        // real context size is unknown; the trigger falls back to its usage sum.
        turnContextTokens: null,
      };
    }
    const replyCompletionEligible =
      streamErr === null &&
      turnResult.error === null &&
      !turnResult.budgetPaused &&
      turnResult.settlement.productOutcome === "completed";
    retainTouchedFiles(turnResult.touchedFiles);
    const streamed = streamedAssistantMessages();
    if (replyCompletionEligible && input.commitCompletedAssistantMessages) {
      pendingProviderReplyCommit = { messages: streamed, mode: "successful" };
    } else if ((touchedFilesByPath.size > 0 || streamed.length > 0) && input.commitCompletedAssistantMessages) {
      // A failed provider may still have durable file effects, and replies the
      // person already watched arrive. Commit both with the user-turn anchor
      // and exact manifest in one transaction before the worker reaches pull.
      // This closes the crash window where recovery could observe a settlement
      // row with no receipt. The worker holds a failed commit until durable
      // retry evidence denies another provider call, so a rerun turn never
      // stores the dropped attempt's replies beside its own.
      pendingProviderReplyCommit = { messages: streamed, mode: "failed" };
    }
    return {
      streamErr,
      sawPersistedFailureEvent,
      unsafeRecoveryEventObserved,
      heldDropError,
      uncommittedAssistantMessages: replyCompletionEligible ? [] : deferredAssistantMessages,
      providerRequestTooLarge:
        providerRequestTooLarge || errorSaysRequestTooLarge(streamErr) || errorSaysRequestTooLarge(turnResult.error),
      providerReplyCommitted:
        replyCompletionEligible && (sawPersistedAssistantMessage || carriedAssistantMessages.length > 0),
      providerSessionDropped: false,
      ...turnResult,
    };
  };

  /**
   * Resume a dropped provider run in its own session until it finishes, the
   * person stops it, or ten continuations are spent. Each wait is announced
   * with a running lifecycle row the chat shows as "Reconnecting".
   */
  let continuationsUsed = 0;
  // Only a run that dropped all ten times gets the "kept dropping" copy; any
  // other stop keeps its own error, which names the real cause.
  let continuationsExhausted = false;
  const continueDroppedProvider = async (first: HeldAttempt): Promise<HeldAttempt> => {
    if (!input.providerContinuation) return first;
    const sleep =
      input.providerContinuation.sleep ??
      ((ms: number, signal: AbortSignal) => awaitWithAbortSignal(Bun.sleep(ms), signal));
    let current = first;
    let providerSessionId = first.providerSessionId;
    while (true) {
      providerSessionId = current.providerSessionId ?? providerSessionId;
      const decision = classifyProviderDropContinuation({
        dropError: current.heldDropError,
        error: current.streamErr ?? current.error,
        provider: input.provider,
        providerSessionId,
        aborted: input.signal.aborted,
        budgetPaused: current.budgetPaused,
        continuationsUsed,
      });
      // Why the run stopped: a drop (`sandbox_stream_closed`, `provider_process_exit`) or the model at capacity.
      const heldCause =
        current.heldDropError?.content.type === "error" ? current.heldDropError.content.cause_code : undefined;
      if (!decision.continue) {
        continuationsExhausted = decision.reason === "attempts_exhausted";
        if (continuationsUsed > 0 || decision.reason !== "not_a_drop") {
          input.log.warn("provider drop continuation stopped", {
            session_id: input.sessionId,
            provider: input.provider,
            reason: decision.reason,
            cause: heldCause,
            continuations_used: continuationsUsed,
          });
        }
        return current;
      }
      try {
        await input.providerContinuation.endDroppedRun();
      } catch (error) {
        input.log.warn("provider drop continuation stopped", {
          session_id: input.sessionId,
          provider: input.provider,
          reason: "previous_run_unconfirmed",
          continuations_used: continuationsUsed,
          error: String(error),
        });
        return current;
      }
      continuationsUsed += 1;
      carriedAssistantMessages.push(...current.uncommittedAssistantMessages);
      const delayMs = providerDropContinuationDelayMs(input.providerContinuation.random);
      input.log.warn("provider run dropped; resuming its session", {
        session_id: input.sessionId,
        provider: input.provider,
        cause: heldCause,
        continuation: continuationsUsed,
        delay_ms: delayMs,
      });
      const reconnectSeq = await nextSeq();
      highestSeq = reconnectSeq;
      await persistAndPublish({
        id: randomUUID(),
        session_id: input.sessionId,
        seq: reconnectSeq,
        role: "system",
        message_type: "lifecycle",
        content: {
          type: "lifecycle",
          status: "running",
          provider_reconnect: {
            attempt: continuationsUsed,
            max_attempts: PROVIDER_DROP_MAX_CONTINUATIONS,
            retry_at: new Date(Date.now() + delayMs).toISOString(),
            ...(heldCause === "provider_capacity" ? { cause: heldCause } : {}),
          },
        },
        parent_id: null,
        subagent_id: null,
        created_at: new Date(),
      });
      // An abort during the wait, or as the resumed run starts, ends the turn on
      // the attempt that dropped — exactly as an abort just before the wait does
      // (`classifyProviderDropContinuation` refuses `aborted`). The caller then
      // settles it like any stopped turn and saves the files that run wrote.
      // Throwing here skipped that save and, for a user Stop, left the chat's
      // sandbox reserved for a redelivery that never comes (#2509).
      try {
        await sleep(delayMs, input.signal);
        current = await runOnce(providerSessionId, { kind: "provider_continuation" });
      } catch (error) {
        // `runOnce` throws the abort reason itself only from its start checks,
        // before the resumed run is handed to the provider.
        if (input.signal.aborted && error === input.signal.reason) return current;
        throw error;
      }
    }
  };

  /**
   * The held drop error is the turn's one honest failure row once no
   * continuation follows. A Stop needs none: the person ended the turn.
   */
  const settleHeldDropError = async (held: HeldAttempt): Promise<AgentTurnExecutionAttempt> => {
    const {
      heldDropError,
      uncommittedAssistantMessages: _uncommitted,
      providerRequestTooLarge: _requestTooLarge,
      ...attempt
    } = held;
    if (!heldDropError || input.signal.aborted || heldDropError.content.type !== "error") return attempt;
    // Re-sequenced: a reconnect row may already sit on the seq the loop gave it.
    // A provider-reported stop (the model at capacity) keeps its own words: the
    // connection never dropped, so "kept dropping" would be false.
    const env: AgentEventEnvelope = {
      ...heldDropError,
      seq: await nextSeq(),
      content:
        continuationsExhausted && heldDropError.content.provider === undefined
          ? { ...heldDropError.content, message: PROVIDER_CONNECTION_LOST_PUBLIC_MESSAGE }
          : heldDropError.content,
    };
    input.observeEvent(env);
    await persistAndPublish(env);
    return { ...attempt, sawPersistedFailureEvent: true };
  };

  /**
   * A provider that refused the request as too large refuses every later
   * request of the same conversation: it resends the whole conversation each
   * time, and it only grows. Resuming it is a dead end (production 2026-10-23..29:
   * Codex chats through a 32 MiB gateway ended on `413 Payload Too Large`; the real
   * Codex 0.160 CLI on a local stub gateway is refused again on the resumed
   * conversation's first request). Drop the provider session, so the next message starts a fresh
   * provider conversation from Studio's bounded transcript recap, like a stale
   * session does. The turn itself keeps its error, with a line saying a new
   * message continues the chat; nothing is replayed here, because tools may
   * already have run in it. The attempt keeps its provider session id for this
   * turn's usage accounting and is marked dropped, so the worker does not
   * persist that id back.
   */
  const dropOversizedProviderSession = async (current: HeldAttempt): Promise<HeldAttempt> => {
    // A turn that still completed was not refused: the row came from elsewhere
    // (e.g. a native sub-agent the provider reports without its id).
    const failed =
      current.error !== null || current.streamErr !== null || current.settlement.productOutcome !== "completed";
    if (!current.providerRequestTooLarge || !failed) return current;
    input.log.warn("provider refused the request as too large; next turn starts a fresh provider session", {
      session_id: input.sessionId,
      provider: input.provider,
      dropped_provider_session_id: current.providerSessionId ?? input.staleProviderSessionId,
    });
    await input.store.updateProviderSessionId(input.sessionId, null);
    return { ...current, providerSessionDropped: true };
  };

  let attempt: HeldAttempt = await runOnce(input.initialSdkSessionId);
  let recoveryAttempts = 0;
  try {
    const recoveryError = attempt.streamErr ?? attempt.error;
    if (input.sandboxRecovery) {
      const decision = classifySandboxStreamRecovery(recoveryError, {
        runtime: input.sandboxRecovery.runtime,
        provider: input.provider,
        authSource: input.sandboxRecovery.authSource,
        aborted: input.signal.aborted,
        recoveryAttempts,
        usageObserved: attempt.usage !== null,
        unsafeEventObserved: attempt.unsafeRecoveryEventObserved,
      });
      if (decision.recoverable) {
        recoveryAttempts = 1;
        let recoveryPhase: "admission" | "replacement" = "admission";
        try {
          input.signal.throwIfAborted();
          const admission = await input.sandboxRecovery.providerAdmissionState();
          input.signal.throwIfAborted();
          if (admission === "present") {
            input.sandboxRecovery.onTelemetry?.({
              event: "sandbox_turn_recovery",
              decision: "blocked",
              reason: SANDBOX_STREAM_RECOVERY_REASONS.ProviderAdmitted,
              recovery_attempt: 0,
            });
          } else {
            recoveryPhase = "replacement";
            const replacement = await input.sandboxRecovery.replaceVanished({
              providerSessionId: decision.providerSessionId,
              signal: input.signal,
            });
            input.signal.throwIfAborted();
            if (replacement === "replaced") {
              const messages = await input.store.loadMessages(input.sessionId);
              input.signal.throwIfAborted();
              input.sandboxRecovery.onTelemetry?.({
                event: "sandbox_turn_recovery",
                decision: "replaced",
                reason: SANDBOX_STREAM_RECOVERY_REASONS.Eligible,
                recovery_attempt: 1,
              });
              attempt = await runOnce(null, { kind: "sandbox_recovery", messages });
            } else {
              input.sandboxRecovery.onTelemetry?.({
                event: "sandbox_turn_recovery",
                decision: "blocked",
                reason:
                  replacement === "provider_admitted"
                    ? SANDBOX_STREAM_RECOVERY_REASONS.ProviderAdmitted
                    : replacement === "already_claimed"
                      ? SANDBOX_STREAM_RECOVERY_REASONS.RetryExhausted
                      : "sandbox_present",
                recovery_attempt: 0,
              });
            }
          }
        } catch (error) {
          input.sandboxRecovery.onTelemetry?.({
            event: "sandbox_turn_recovery",
            decision: "failed",
            reason: recoveryPhase === "admission" ? "admission_check_failed" : "replacement_failed",
            recovery_attempt: 1,
          });
          throw error;
        }
      } else if (decision.reason !== SANDBOX_STREAM_RECOVERY_REASONS.NotVanishedStream) {
        input.sandboxRecovery.onTelemetry?.({
          event: "sandbox_turn_recovery",
          decision: "blocked",
          reason: decision.reason,
          recovery_attempt: 0,
        });
      }
    }
    if (
      recoveryAttempts === 0 &&
      (isStaleSessionError(attempt.streamErr, input.provider) || isStaleSessionError(attempt.error, input.provider))
    ) {
      input.log.warn("stale SDK session, clearing + retrying", {
        session_id: input.sessionId,
        provider: input.provider,
        stale_provider_session_id: input.staleProviderSessionId,
      });
      await input.store.updateProviderSessionId(input.sessionId, null);
      if (!input.signal.aborted) attempt = await runOnce(null);
    }
    attempt = await continueDroppedProvider(attempt);
    attempt = await dropOversizedProviderSession(attempt);
  } catch (error) {
    try {
      await commitTerminalProviderReply(await settleHeldDropError(attempt), "recovery_failure_exit");
    } catch (receiptError) {
      throw new AggregateError([error, receiptError], "Provider recovery and failed reply persistence both failed");
    }
    throw error;
  }
  return commitTerminalProviderReply(await settleHeldDropError(attempt), "terminal_return");
}

/** Says what a new message does next; added once, on the root agent's refusal only. */
function withRequestTooLargeHint(env: AgentEventEnvelope): AgentEventEnvelope {
  if (!isRootRequestTooLargeError(env) || env.content.type !== "error") return env;
  if (env.content.message.includes(PROVIDER_REQUEST_TOO_LARGE_HINT)) return env;
  return {
    ...env,
    content: { ...env.content, message: `${env.content.message}\n\n${PROVIDER_REQUEST_TOO_LARGE_HINT}` },
  };
}

/** The root agent's own terminal error, in the provider's words, says the request was too large. */
function isRootRequestTooLargeError(env: AgentEventEnvelope): boolean {
  return (
    env.subagent_id === null &&
    env.message_type === "error" &&
    env.content.type === "error" &&
    isProviderRequestTooLargeMessage(env.content.message)
  );
}

function errorSaysRequestTooLarge(error: unknown): boolean {
  return error instanceof Error && isProviderRequestTooLargeMessage(error.message);
}
