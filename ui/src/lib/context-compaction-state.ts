import {
  type AgentEventEnvelope,
  type AgentSessionStatus,
  isContextCompactionErrorPayload,
} from "../api/agent-session";

/**
 * Intentionally duplicated from the worker's
 * COMPACT_PRESERVE_RECENT_ENTRIES + COMPACT_MIN_SUMMARIZABLE_ENTRIES. The UI
 * cannot import worker modules, so this characterization constant is pinned by
 * tests on both sides of the package boundary.
 */
export const CONTEXT_COMPACTION_MIN_MESSAGE_ENTRIES = 6;

export type ContextCompactionEditPermission = "unknown" | "editor" | "viewer";

export type ContextCompactionRequestResult =
  | { kind: "noop"; reason: "not_enough_messages" | "summary_unavailable" }
  | { kind: "quota_exhausted" }
  | { kind: "cooldown"; retryAfterSeconds: number; announcedRetryAfterSeconds?: number }
  | { kind: "cooldown_expired" }
  | { kind: "oversize" }
  | { kind: "failure"; reason: string; retryable: boolean }
  | { kind: "scheduled"; reason: string }
  | { kind: "cancelled"; reason: string };

export type ContextCompactionAction = "immediate" | "schedule" | "cancel";

export interface ContextCompactionAwaitingBoundary {
  sessionId: string;
  compactedThroughSeq: number;
  publishFailed: boolean;
}

export type ContextCompactionStateKind =
  | "permission_unknown"
  | "read_only"
  | "archived"
  | "deferred"
  | "reconciling"
  | "compacting"
  | "busy"
  | "awaiting_user"
  | "failure"
  | "insufficient"
  | "eligible"
  | "unavailable";

export interface ContextCompactionState {
  kind: ContextCompactionStateKind;
  action: ContextCompactionAction | null;
  actionLabel: string;
  description: string;
  actionDisabled: boolean;
  canCompact: boolean;
  announcement: string;
}

export interface ContextCompactionStateInput {
  editPermission: ContextCompactionEditPermission;
  projectArchived: boolean;
  sessionStatus: AgentSessionStatus | null;
  /** Reserved for PR7's durable request token; no backend state is invented here. */
  deferredPending: boolean;
  /** HTTP committed, but the matching durable transcript boundary is not visible yet. */
  awaitingBoundary: boolean;
  awaitingBoundaryPublishFailed: boolean;
  localCompacting: boolean;
  localActionPending?: ContextCompactionAction | null;
  requestResult: ContextCompactionRequestResult | null;
  eligible: boolean;
}

type CompactionEnvelope = Pick<AgentEventEnvelope, "seq" | "content">;

export function deriveContextCompactionState(input: ContextCompactionStateInput): ContextCompactionState {
  if (input.projectArchived) {
    return disabledState(
      "archived",
      "Archived chat",
      "Archived chats keep their recap history but cannot be compacted.",
    );
  }
  if (input.editPermission === "unknown") {
    return disabledState(
      "permission_unknown",
      "Checking edit access…",
      "Compaction controls appear after edit access is confirmed.",
    );
  }
  if (input.editPermission === "viewer") {
    return disabledState("read_only", "View only", "Only project editors can compact this chat's context.");
  }
  if (input.deferredPending) {
    return withRequestResultNotice(
      {
        kind: "deferred",
        action: "cancel",
        actionLabel:
          input.localActionPending === "cancel" ? "Cancelling scheduled compaction…" : "Cancel scheduled compaction",
        description:
          "Compaction is scheduled for the next safe pre-turn boundary. The context meter stays unchanged until it commits.",
        actionDisabled: input.localActionPending === "cancel",
        canCompact: input.localActionPending !== "cancel",
        announcement: input.localActionPending === "cancel" ? "Cancelling scheduled context compaction." : "",
      },
      input.requestResult,
    );
  }
  if (input.awaitingBoundary) {
    return disabledState(
      "reconciling",
      "Syncing compaction receipt…",
      input.awaitingBoundaryPublishFailed
        ? "Context was compacted, but live receipt delivery was delayed. Reload this chat if it does not appear."
        : "Context was compacted. The meter will update when its durable receipt finishes syncing.",
      "Context was compacted. Waiting for its receipt to sync.",
    );
  }
  if (input.localCompacting || input.sessionStatus === "compacting") {
    return disabledState(
      "compacting",
      "Compacting context…",
      "Creating a continuity recap. The context meter will change only after the receipt is committed.",
      "Compacting context.",
    );
  }
  if (input.requestResult?.kind === "quota_exhausted" || input.requestResult?.kind === "oversize") {
    const quota = input.requestResult.kind === "quota_exhausted";
    return disabledState(
      "unavailable",
      quota ? "Billing limit reached" : "Cannot compact safely yet",
      quota
        ? "Your billing limit has been reached. Update billing or ask a team admin before compacting this chat."
        : "This chat cannot be compacted safely yet. Start a new chat to continue with a smaller context.",
      quota
        ? "Billing limit reached. Update billing before compacting this chat."
        : "This chat cannot be compacted safely yet.",
    );
  }
  if (input.sessionStatus === "queued" || input.sessionStatus === "running") {
    const state = input.eligible
      ? {
          kind: "busy" as const,
          action: "schedule" as const,
          actionLabel:
            input.localActionPending === "schedule" ? "Scheduling compaction…" : "Compact before the agent continues",
          description: "Schedule a continuity recap for the next safe pre-turn boundary.",
          actionDisabled: input.localActionPending === "schedule",
          canCompact: input.localActionPending !== "schedule",
          announcement: input.localActionPending === "schedule" ? "Scheduling context compaction." : "",
        }
      : disabledState(
          "busy",
          "Available after a few more messages",
          "This chat needs a few more messages before compaction can be scheduled.",
        );
    return withRequestResultNotice(state, input.requestResult);
  }
  if (input.sessionStatus === "awaiting_user") {
    return withRequestResultNotice(
      disabledState("awaiting_user", "Answer the agent to compact", "The pending question is part of the active turn."),
      input.requestResult,
    );
  }
  if (input.sessionStatus === "error" || input.sessionStatus === "interrupted" || input.sessionStatus === "archived") {
    return withRequestResultNotice(
      disabledState(
        "unavailable",
        "Compaction unavailable",
        "This settled session keeps its existing context and recap history.",
      ),
      input.requestResult,
    );
  }
  if (input.requestResult?.kind === "cancelled") {
    return withRequestResultNotice(idleCompactionState(input), input.requestResult);
  }
  if (input.requestResult?.kind === "cooldown") {
    const { retryAfterSeconds, announcedRetryAfterSeconds = retryAfterSeconds } = input.requestResult;
    const notice = `Context compaction is temporarily unavailable. Try again in ${retryAfterSeconds} ${retryAfterSeconds === 1 ? "second" : "seconds"}.`;
    return {
      kind: "failure",
      action: "immediate",
      actionLabel: `Try again in ${retryAfterSeconds}s`,
      description: notice,
      actionDisabled: true,
      canCompact: false,
      announcement: `Context compaction is temporarily unavailable. Try again in ${announcedRetryAfterSeconds} ${
        announcedRetryAfterSeconds === 1 ? "second" : "seconds"
      }.`,
    };
  }
  if (input.requestResult?.kind === "cooldown_expired") {
    return {
      ...idleCompactionState(input),
      announcement: "Context compaction is available again.",
    };
  }
  if (input.requestResult?.kind === "failure") {
    if (!input.requestResult.retryable) {
      return disabledState(
        "unavailable",
        "Compaction unavailable",
        input.requestResult.reason,
        input.requestResult.reason,
      );
    }
    if (!input.eligible) {
      return withRequestResultNotice(idleCompactionState(input), input.requestResult);
    }
    return {
      kind: "failure",
      action: "immediate",
      actionLabel: "Try again",
      description: input.requestResult.reason,
      actionDisabled: false,
      canCompact: true,
      announcement: input.requestResult.reason,
    };
  }
  if (input.requestResult?.kind === "noop" || !input.eligible) {
    return disabledState(
      "insufficient",
      "Available after a few more messages",
      input.requestResult?.reason === "summary_unavailable"
        ? "A continuity recap could not be created. New conversation turns will make another attempt available."
        : "Compaction keeps recent messages verbatim, so this chat needs a few more turns first.",
      input.requestResult ? "Context was not compacted. A few more messages are needed." : "",
    );
  }
  if (input.sessionStatus === "idle") return idleCompactionState(input);
  return disabledState(
    "unavailable",
    "Compaction unavailable",
    "Session status must be known before context can be compacted.",
  );
}

function idleCompactionState(input: ContextCompactionStateInput): ContextCompactionState {
  if (!input.eligible) {
    return disabledState(
      "insufficient",
      "Available after a few more messages",
      "Compaction keeps recent messages verbatim, so this chat needs a few more turns first.",
    );
  }
  return {
    kind: "eligible",
    action: "immediate",
    actionLabel: input.localActionPending === "immediate" ? "Compacting context…" : "Compact now",
    description: "Replace older active context with a continuity recap. Full chat history and files stay available.",
    actionDisabled: input.localActionPending === "immediate",
    canCompact: input.localActionPending !== "immediate",
    announcement: input.localActionPending === "immediate" ? "Compacting context." : "",
  };
}

function withRequestResultNotice(
  state: ContextCompactionState,
  result: ContextCompactionRequestResult | null,
): ContextCompactionState {
  if (!result || result.kind === "noop") return state;
  if (
    result.kind === "quota_exhausted" ||
    result.kind === "cooldown" ||
    result.kind === "cooldown_expired" ||
    result.kind === "oversize"
  )
    return state;
  if (state.announcement) return state;
  if (result.kind === "scheduled") {
    return {
      ...state,
      announcement: result.reason,
    };
  }
  const notice = result.reason;
  return {
    ...state,
    description: `${notice} ${state.description}`,
    announcement: notice,
  };
}

export interface DeferredCompactionTimeline {
  pendingRequestId: string | null;
  requestResult: ContextCompactionRequestResult | null;
}

export function resolveDeferredCompactionTimeline(
  envelopes: readonly CompactionEnvelope[],
  hydratedRequestId: string | null,
  dismissedRequestIds: readonly string[] = [],
): DeferredCompactionTimeline {
  const terminal = latestDeferredTerminal(envelopes, dismissedRequestIds);
  if (hydratedRequestId) {
    if (!terminal || terminal.requestId !== hydratedRequestId) {
      return { pendingRequestId: hydratedRequestId, requestResult: null };
    }
    return {
      pendingRequestId: null,
      requestResult: terminal.kind === "success" ? null : deferredFailureResult(terminal),
    };
  }
  if (!terminal || terminal.kind === "success") {
    return { pendingRequestId: null, requestResult: null };
  }
  return { pendingRequestId: null, requestResult: deferredFailureResult(terminal) };
}

export function latestDeferredCompactionTerminalSeq(envelopes: readonly CompactionEnvelope[]): number | null {
  return latestDeferredTerminal(envelopes)?.seq ?? null;
}

export function deferredCompactionTerminalRequestIds(envelopes: readonly CompactionEnvelope[]): string[] {
  const requestIds = new Set<string>();
  for (const envelope of envelopes) {
    const terminal = deferredTerminalForEnvelope(envelope);
    if (terminal) requestIds.add(terminal.requestId);
  }
  return [...requestIds];
}

export function compactRequestAfterConfirmedCancel(
  hydratedRequestId: string | null,
  cancelledRequestId: string,
): string | null {
  return hydratedRequestId === cancelledRequestId ? null : hydratedRequestId;
}

export function shouldApplyCompactionHydration(input: {
  expectedGeneration: number;
  currentGeneration: number;
  terminalSeqAtStart: number | null;
  terminalSeqNow: number | null;
  requestedSessionId: string;
  responseSessionId: string | null;
}): boolean {
  return (
    input.expectedGeneration === input.currentGeneration &&
    input.terminalSeqAtStart === input.terminalSeqNow &&
    input.responseSessionId === input.requestedSessionId
  );
}

type DeferredTerminal =
  | { kind: "success"; requestId: string; seq: number }
  | {
      kind: "failure" | "expired";
      requestId: string;
      seq: number;
      reason: NonNullable<Extract<AgentEventEnvelope["content"], { type: "error" }>["reason"]>;
      turnContinued: boolean;
    };

function latestDeferredTerminal(
  envelopes: readonly CompactionEnvelope[],
  dismissedRequestIds: readonly string[] = [],
): DeferredTerminal | null {
  const dismissed = new Set(dismissedRequestIds);
  let latest: DeferredTerminal | null = null;
  for (const envelope of envelopes) {
    const terminal = deferredTerminalForEnvelope(envelope);
    if (terminal && dismissed.has(terminal.requestId)) continue;
    if (terminal && (!latest || terminal.seq > latest.seq)) latest = terminal;
  }
  return latest;
}

function deferredTerminalForEnvelope(envelope: CompactionEnvelope): DeferredTerminal | null {
  const payload = envelope.content;
  if (payload.type === "compact_boundary" && payload.trigger === "deferred" && payload.requestId) {
    return { kind: "success", requestId: payload.requestId, seq: envelope.seq };
  }
  if (payload.type === "error" && isContextCompactionErrorPayload(payload)) {
    return {
      kind: payload.code === "context_compaction_expired" ? "expired" : "failure",
      requestId: payload.requestId,
      seq: envelope.seq,
      reason: payload.reason,
      turnContinued: payload.turnContinued,
    };
  }
  return null;
}

function deferredFailureResult(
  terminal: Extract<DeferredTerminal, { kind: "failure" | "expired" }>,
): ContextCompactionRequestResult {
  if (terminal.reason === "not_enough_messages") {
    return { kind: "noop", reason: terminal.reason };
  }
  if (terminal.reason === "input_exceeds_summary_limit") {
    return { kind: "oversize" };
  }
  return {
    kind: "failure",
    reason: `${deferredReasonCopy(terminal.kind, terminal.reason)} ${
      terminal.turnContinued ? "The agent continued this turn." : "The turn did not continue."
    }`,
    retryable: terminal.reason !== "session_archived",
  };
}

function deferredReasonCopy(
  kind: "failure" | "expired",
  reason: NonNullable<Extract<AgentEventEnvelope["content"], { type: "error" }>["reason"]>,
): string {
  switch (reason) {
    case "not_enough_messages":
      return "Scheduled compaction did not run because the chat needs more messages.";
    case "summary_unavailable":
      return "Scheduled compaction could not create a continuity recap.";
    case "summary_timeout":
      return "Scheduled compaction timed out.";
    case "provider_failure":
      return "Scheduled compaction could not reach the recap provider.";
    case "provider_changed":
      return "Scheduled compaction expired because the provider changed.";
    case "session_archived":
      return "Scheduled compaction expired because the conversation was archived.";
    default:
      return kind === "expired" ? "Scheduled compaction expired." : "Scheduled compaction failed.";
  }
}

export function hasObservedContextCompactionBoundary(
  envelopes: readonly CompactionEnvelope[],
  awaiting: ContextCompactionAwaitingBoundary,
): boolean {
  return envelopes.some(
    (envelope) =>
      envelope.content.type === "compact_boundary" &&
      envelope.content.compactedThroughSeq === awaiting.compactedThroughSeq,
  );
}

export function awaitingBoundaryForCommittedCompaction(
  sessionId: string,
  result: { compacted: boolean; reason: string | null; throughSeq: number | null },
  envelopes: readonly CompactionEnvelope[],
): ContextCompactionAwaitingBoundary | null {
  if (!result.compacted || result.throughSeq === null) return null;
  const awaiting = {
    sessionId,
    compactedThroughSeq: result.throughSeq,
    publishFailed: result.reason === "publish_failed",
  };
  return hasObservedContextCompactionBoundary(envelopes, awaiting) ? null : awaiting;
}

export function countCompactionEligibleMessages(envelopes: readonly CompactionEnvelope[]): number {
  let compactedThroughSeq = Number.NEGATIVE_INFINITY;
  for (let index = envelopes.length - 1; index >= 0; index -= 1) {
    const payload = envelopes[index]?.content;
    if (payload?.type === "compact_boundary") {
      compactedThroughSeq = payload.compactedThroughSeq;
      break;
    }
  }

  return envelopes.reduce((count, envelope) => {
    if (envelope.seq <= compactedThroughSeq) return count;
    const payload = envelope.content;
    return payload.type === "message" && payload.text.trim().length > 0 ? count + 1 : count;
  }, 0);
}

export function describeContextCompactionFailure(code: string | null, fallback: string): string {
  switch (code) {
    case "COMPACTION_TIMEOUT":
      return "Context compaction timed out. Try again.";
    case "COMPACTION_CLAIM_LOST":
      return "Another compaction request took priority. Try again.";
    case "SESSION_BUSY":
      return "This turn changed before compaction could start. Try again when it finishes.";
    case "SESSION_NOT_COMPACTABLE":
      return "This session can no longer be compacted.";
    default:
      return fallback.trim() || "Context could not be compacted. Try again.";
  }
}

export function isContextCompactionFailureRetryable(code: string | null): boolean {
  return code !== "SESSION_NOT_COMPACTABLE";
}

function disabledState(
  kind: Exclude<ContextCompactionStateKind, "failure" | "eligible">,
  actionLabel: string,
  description: string,
  announcement = "",
): ContextCompactionState {
  return {
    kind,
    action: null,
    actionLabel,
    description,
    actionDisabled: true,
    canCompact: false,
    announcement,
  };
}
