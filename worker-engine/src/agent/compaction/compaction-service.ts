/**
 * Conversation compaction engine. Ties the summary prompt + summarizer to the
 * session store: summarize the transcript, persist a `compact_boundary` message,
 * and reset the provider session so the next turn resumes from the recap instead
 * of re-reading the whole conversation. Cost lever #1 (.agents/cost-optimizations.md).
 *
 * Pattern mirrors Claude Code's /compact (boundary marker + summary + recent
 * turns preserved verbatim), adapted to our resume-by-provider-session model.
 */

import {
  type AgentEventEnvelope,
  CONTEXT_COMPACTION_ERROR_CODES,
  type CompactBoundaryMetrics,
  type ContextCompactionErrorReason,
  isAgentEventOf,
} from "@/shared/types/events.ts";
import { buildFreshSessionTranscriptPrompt } from "../stale-session-context.ts";
import { buildCompactionRecapPrompt, type CompactTranscriptEntry } from "./compaction-prompt.ts";
import {
  COMPACTION_SUMMARY_TIMEOUT_MS,
  CompactionFinalizeError,
  CompactionSummaryTimeoutError,
  type DeferredCompactionStopReason,
  type DeferredCompactionTerminalInput,
  type DeferredCompactionTerminalResult,
  type FinalizeCompactionResult,
  runWithCompactionSummaryTimeout,
} from "./compaction-store.ts";
import { buildContinuityProjection } from "./continuity-projection.ts";
import {
  buildTranscriptAdmission,
  type SummarizeTranscriptOptions,
  summarizeTranscript,
} from "./summarize-transcript.ts";

/** Most-recent message turns kept verbatim after a compaction; the rest are summarized. */
export const COMPACT_PRESERVE_RECENT_ENTRIES = 4;
/** Refuse to compact when fewer than this many message turns would be summarized. */
export const COMPACT_MIN_SUMMARIZABLE_ENTRIES = 2;

interface SeqEntry {
  seq: number;
  entry: CompactTranscriptEntry;
}

/** Project transcript envelopes to role/text entries — user/assistant messages only. */
export function transcriptEntries(messages: readonly AgentEventEnvelope[]): SeqEntry[] {
  const out: SeqEntry[] = [];
  for (const m of messages) {
    if (!isAgentEventOf(m, "message")) continue;
    const text = m.content.text.trim();
    if (text) out.push({ seq: m.seq, entry: { role: m.content.role, text } });
  }
  return out;
}

export interface BoundaryInfo {
  summary: string;
  compactedThroughSeq: number;
}

/** The most recent compaction boundary in the transcript, or null. */
export function findLastCompactBoundary(messages: readonly AgentEventEnvelope[]): BoundaryInfo | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && isAgentEventOf(m, "compact_boundary")) {
      return { summary: m.content.summary, compactedThroughSeq: m.content.compactedThroughSeq };
    }
  }
  return null;
}

/**
 * Seed prompt for a fresh provider session. After a compaction, seed from the
 * recap summary plus the verbatim turns since the boundary; otherwise (a genuine
 * stale-session crash, no boundary) fall back to the recent-transcript recap.
 */
export function buildResumeSeedPrompt(messages: readonly AgentEventEnvelope[], currentPrompt: string): string {
  const boundary = findLastCompactBoundary(messages);
  if (!boundary) return buildFreshSessionTranscriptPrompt(messages, currentPrompt);
  const recentVerbatim = transcriptEntries(messages)
    .filter((e) => e.seq > boundary.compactedThroughSeq)
    .map((e) => e.entry);
  // The current prompt is already persisted as the latest user message, so it
  // lands in `recentVerbatim`; buildCompactionRecapPrompt appends it again as the
  // request. Drop the duplicate tail (exact or augmented-prefix, mirroring
  // stale-session-context) so the model doesn't see the prompt twice.
  const last = recentVerbatim.at(-1);
  const current = currentPrompt.trim();
  if (last?.role === "user" && (last.text === current || current.startsWith(last.text))) {
    recentVerbatim.pop();
  }
  return buildCompactionRecapPrompt({ summary: boundary.summary, recentVerbatim, currentPrompt });
}

interface CompactionBoundaryDraftBase {
  sessionId: string;
  summary: string;
  compactedThroughSeq: number;
  createdAt: Date;
  metrics?: CompactBoundaryMetrics;
}

export type CompactionBoundaryDraft =
  | (CompactionBoundaryDraftBase & { trigger: "manual"; requestId?: never })
  | (CompactionBoundaryDraftBase & { trigger: "auto"; requestId?: never })
  | (CompactionBoundaryDraftBase & { trigger: "deferred"; requestId: string });

export type CompactionTrigger = "manual" | "auto" | { trigger: "deferred"; requestId: string };
type CompactionAdmissionMetrics = Record<"eligibleEntries" | "serializedChars" | "limitChars", number>;
type CompactionAdmissionReportMetrics = Record<"eligible_entries" | "serialized_chars" | "limit_chars", number>;

export type CompactResult =
  | {
      outcome: "committed";
      compacted: true;
      boundary: AgentEventEnvelope;
      summary: string;
      throughSeq: number;
    }
  | {
      outcome: "noop";
      compacted: false;
      reason: "not_enough_messages" | "summary_unavailable";
    }
  | ({
      outcome: "noop";
      compacted: false;
      reason: "input_exceeds_summary_limit";
    } & CompactionAdmissionMetrics)
  | {
      outcome: "lost_claim";
      compacted: false;
      reason: "lost_claim" | "turn_interrupted";
    };

export interface CompactDeps {
  loadMessages: (sessionId: string) => Promise<AgentEventEnvelope[]>;
  /**
   * Atomically insert the boundary, reset provider resume state, and restore
   * the caller-specific session status. The returned boundary is the exact
   * committed database row.
   */
  finalizeBoundary: (draft: CompactionBoundaryDraft) => Promise<FinalizeCompactionResult>;
  /** Injected in tests; defaults to the real Anthropic-backed summarizer. */
  summarize?: (transcript: string, opts: SummarizeTranscriptOptions) => Promise<string | null>;
  summarizeOptions?: SummarizeTranscriptOptions;
  /** Caller-measured token accounting persisted on the committed boundary row. */
  boundaryMetrics?: CompactBoundaryMetrics;
  abortSignal?: AbortSignal;
}

export interface AutomaticCompactionReport extends Partial<CompactionAdmissionReportMetrics> {
  trigger: "auto" | "deferred";
  outcome: "committed" | "noop" | "lost_claim" | "failed" | "rollback";
  reason: string | null;
  durationMs: number;
}

export interface AutomaticCompactionDeps extends CompactDeps {
  publishBoundary: (boundary: AgentEventEnvelope) => void;
  recordOutcome: (report: AutomaticCompactionReport) => void;
  onFailure: () => void;
  summaryTimeoutMs?: number;
}

export interface DeferredCompactionReport extends Partial<CompactionAdmissionReportMetrics> {
  outcome: "committed" | "terminal_failure" | "lost_claim" | "failed" | "rollback";
  reason: string | null;
  durationMs: number;
}

export interface DeferredCompactionDeps extends CompactDeps {
  finalizeTerminal: (input: DeferredCompactionTerminalInput) => Promise<DeferredCompactionTerminalResult>;
  publishEvent: (event: AgentEventEnvelope) => void;
  recordOutcome: (report: DeferredCompactionReport) => void;
  summaryTimeoutMs?: number;
  abortSignal?: AbortSignal;
}

const DEFERRED_COMPACTION_FAILURE_MESSAGES = {
  not_enough_messages: "Scheduled context compaction no longer has enough history; the turn continued.",
  summary_unavailable: "Scheduled context compaction returned no recap; the turn continued with existing context.",
  input_exceeds_summary_limit: "Scheduled context compaction input exceeds the safe summary limit; the turn continued.",
  summary_timeout: "Scheduled context compaction timed out; the turn continued with existing context.",
  provider_failure: "Scheduled context compaction could not finish; the turn continued with existing context.",
} as const satisfies Record<Exclude<ContextCompactionErrorReason, "provider_changed" | "session_archived">, string>;

/**
 * Keep automatic caller orchestration out of the hot worker: compact, publish
 * only the committed row, and report whether the current job still owns the turn.
 */
export async function compactAgentSessionAutomatically(
  deps: AutomaticCompactionDeps,
  sessionId: string,
): Promise<{ providerSessionReset: boolean; stopTurn: boolean }> {
  const startedAt = performance.now();
  try {
    const summarize = deps.summarize ?? summarizeTranscript;
    const result = await compactAgentSession(
      {
        ...deps,
        summarize: (transcript, options) =>
          runWithCompactionSummaryTimeout(
            (abortSignal) => summarize(transcript, { ...options, abortSignal }),
            deps.summaryTimeoutMs ?? COMPACTION_SUMMARY_TIMEOUT_MS,
            deps.abortSignal,
          ),
      },
      sessionId,
      "auto",
    );
    let reason: string | null = result.outcome === "committed" ? null : result.reason;
    if (result.outcome === "committed") {
      try {
        deps.publishBoundary(result.boundary);
      } catch {
        reason = "publish_failed";
      }
    }
    deps.recordOutcome({
      trigger:
        result.outcome === "committed" &&
        isAgentEventOf(result.boundary, "compact_boundary") &&
        result.boundary.content.trigger === "deferred"
          ? "deferred"
          : "auto",
      outcome: result.outcome,
      reason,
      durationMs: Math.round(performance.now() - startedAt),
      ...admissionMetrics(result),
    });
    return {
      providerSessionReset: result.outcome === "committed",
      stopTurn: result.outcome === "lost_claim",
    };
  } catch (err: unknown) {
    if (deps.abortSignal?.aborted) {
      deps.recordOutcome({
        trigger: "auto",
        outcome: "lost_claim",
        reason: "turn_interrupted",
        durationMs: Math.round(performance.now() - startedAt),
      });
      return { providerSessionReset: false, stopTurn: true };
    }
    deps.onFailure();
    const reason =
      err instanceof CompactionFinalizeError
        ? err.reason
        : err instanceof CompactionSummaryTimeoutError
          ? "summary_timeout"
          : "summary_failed";
    deps.recordOutcome({
      trigger: "auto",
      outcome: reason === "transaction_rollback" ? "rollback" : "failed",
      reason,
      durationMs: Math.round(performance.now() - startedAt),
    });
    return { providerSessionReset: false, stopTurn: false };
  }
}

/**
 * Consume one observed deferred token. Terminal summarizer outcomes resolve to
 * a durable typed event and continue the turn; database finalization failures
 * remain retryable and propagate into the queue's existing nack path.
 */
export async function consumeDeferredCompactionRequest(
  deps: DeferredCompactionDeps,
  sessionId: string,
  requestId: string,
  now: Date = new Date(),
): Promise<{
  providerSessionReset: boolean;
  stopTurn?: true;
  outcome: "committed" | "terminal_failure" | "lost_claim";
}> {
  const startedAt = performance.now();
  const record = (
    outcome: DeferredCompactionReport["outcome"],
    reason: string | null,
    metrics: Partial<CompactionAdmissionReportMetrics> = {},
  ): void => {
    deps.recordOutcome({
      outcome,
      reason,
      durationMs: Math.round(performance.now() - startedAt),
      ...metrics,
    });
  };
  const publishCommitted = (event: AgentEventEnvelope): "publish_failed" | null => {
    try {
      deps.publishEvent(event);
      return null;
    } catch {
      return "publish_failed";
    }
  };
  const interrupted = (): {
    providerSessionReset: false;
    stopTurn: true;
    outcome: "lost_claim";
  } => {
    record("lost_claim", "turn_interrupted");
    return { providerSessionReset: false, stopTurn: true, outcome: "lost_claim" };
  };
  const resolveTerminal = async (
    reason: Extract<
      ContextCompactionErrorReason,
      Exclude<ContextCompactionErrorReason, "provider_changed" | "session_archived">
    >,
    metrics: Partial<CompactionAdmissionReportMetrics> = {},
  ): Promise<{
    providerSessionReset: false;
    stopTurn?: true;
    outcome: "terminal_failure" | "lost_claim";
  }> => {
    if (deps.abortSignal?.aborted) return interrupted();
    const terminal = await deps.finalizeTerminal({
      sessionId,
      requestId,
      code: CONTEXT_COMPACTION_ERROR_CODES.failed,
      reason,
      message: DEFERRED_COMPACTION_FAILURE_MESSAGES[reason],
      createdAt: now,
    });
    if (terminal.outcome === "lost_claim") {
      record("lost_claim", terminal.reason ?? "claim_lost");
      return {
        providerSessionReset: false,
        ...(terminal.reason ? { stopTurn: true as const } : {}),
        outcome: "lost_claim",
      };
    }
    record("terminal_failure", publishCommitted(terminal.event) ?? reason, metrics);
    return { providerSessionReset: false, outcome: "terminal_failure" };
  };

  const summarize = deps.summarize ?? summarizeTranscript;
  if (deps.abortSignal?.aborted) return interrupted();
  let messages: AgentEventEnvelope[];
  try {
    messages = await deps.loadMessages(sessionId);
  } catch (err: unknown) {
    record("failed", "load_failed");
    throw err;
  }
  let result: CompactResult;
  let lostClaimReason: DeferredCompactionStopReason | undefined;
  try {
    result = await compactAgentSession(
      {
        ...deps,
        finalizeBoundary: async (draft) => {
          if (deps.abortSignal?.aborted) {
            lostClaimReason = "turn_interrupted";
            return { outcome: "lost_claim", reason: lostClaimReason };
          }
          const finalized = await deps.finalizeBoundary(draft);
          if (finalized.outcome === "lost_claim") lostClaimReason = finalized.reason;
          return finalized;
        },
        loadMessages: async () => messages,
        summarize: (entries, options) =>
          runWithCompactionSummaryTimeout(
            (abortSignal) => summarize(entries, { ...options, abortSignal }),
            deps.summaryTimeoutMs ?? COMPACTION_SUMMARY_TIMEOUT_MS,
            deps.abortSignal,
          ),
      },
      sessionId,
      { trigger: "deferred", requestId },
      now,
    );
  } catch (err: unknown) {
    if (err instanceof CompactionFinalizeError) {
      record(err.reason === "transaction_rollback" ? "rollback" : "failed", err.reason);
      throw err;
    }
    return resolveTerminal(err instanceof CompactionSummaryTimeoutError ? "summary_timeout" : "provider_failure");
  }

  if (result.outcome === "committed") {
    record("committed", publishCommitted(result.boundary));
    return { providerSessionReset: true, outcome: "committed" };
  }
  if (result.outcome === "lost_claim") {
    const reason = lostClaimReason ?? result.reason;
    record("lost_claim", reason === "lost_claim" ? "claim_lost" : reason);
    return {
      providerSessionReset: false,
      ...(lostClaimReason || result.reason === "turn_interrupted" ? { stopTurn: true as const } : {}),
      outcome: "lost_claim",
    };
  }
  return resolveTerminal(result.reason, admissionMetrics(result));
}

export function admissionMetrics(result: CompactResult): Partial<CompactionAdmissionReportMetrics> {
  return result.outcome === "noop" && result.reason === "input_exceeds_summary_limit"
    ? {
        eligible_entries: result.eligibleEntries,
        serialized_chars: result.serializedChars,
        limit_chars: result.limitChars,
      }
    : {};
}

/**
 * Compact a session: summarize everything since the last boundary (minus the
 * preserved recent tail), persist a compact_boundary message, and reset the
 * provider session. Idempotent-ish — a session with too little new history is a
 * no-op. `now` is injectable so callers/tests control the boundary timestamp.
 */
export async function compactAgentSession(
  deps: CompactDeps,
  sessionId: string,
  trigger: CompactionTrigger,
  now: Date = new Date(),
): Promise<CompactResult> {
  if (deps.abortSignal?.aborted) return { outcome: "lost_claim", compacted: false, reason: "turn_interrupted" };
  const messages = await deps.loadMessages(sessionId);
  if (deps.abortSignal?.aborted) return { outcome: "lost_claim", compacted: false, reason: "turn_interrupted" };
  const lastBoundary = findLastCompactBoundary(messages);
  const sinceBoundary = lastBoundary ? messages.filter((m) => m.seq > lastBoundary.compactedThroughSeq) : messages;
  const entries = transcriptEntries(sinceBoundary);
  const summarizable = entries.slice(0, Math.max(0, entries.length - COMPACT_PRESERVE_RECENT_ENTRIES));
  if (summarizable.length < COMPACT_MIN_SUMMARIZABLE_ENTRIES) {
    return { outcome: "noop", compacted: false, reason: "not_enough_messages" };
  }
  const admission = buildTranscriptAdmission(summarizable.map(({ seq, entry }) => ({ seq, ...entry })));
  if (admission.outcome === "oversize") {
    return {
      outcome: "noop",
      compacted: false,
      reason: "input_exceeds_summary_limit",
      eligibleEntries: admission.eligibleEntries,
      serializedChars: admission.serializedChars,
      limitChars: admission.limitChars,
    };
  }

  const summarize = deps.summarize ?? summarizeTranscript;
  const summarizeOptions = deps.summarizeOptions ?? {};
  const optionsWithContinuity = lastBoundary
    ? {
        ...summarizeOptions,
        continuityProjection: buildContinuityProjection(messages, lastBoundary.summary),
      }
    : summarizeOptions;
  if (deps.abortSignal?.aborted) return { outcome: "lost_claim", compacted: false, reason: "turn_interrupted" };
  const summary = await summarize(admission.transcript, optionsWithContinuity);
  if (!summary) return { outcome: "noop", compacted: false, reason: "summary_unavailable" };

  if (deps.abortSignal?.aborted) return { outcome: "lost_claim", compacted: false, reason: "turn_interrupted" };
  const throughSeq = admission.finalSequence;
  if (throughSeq === null) return { outcome: "noop", compacted: false, reason: "not_enough_messages" };
  const triggerInput =
    typeof trigger === "string" ? { trigger } : { trigger: trigger.trigger, requestId: trigger.requestId };
  const finalized = await deps.finalizeBoundary({
    sessionId,
    summary,
    compactedThroughSeq: throughSeq,
    ...triggerInput,
    ...(deps.boundaryMetrics ? { metrics: deps.boundaryMetrics } : {}),
    createdAt: now,
  } as CompactionBoundaryDraft);
  if (finalized.outcome === "lost_claim") {
    return { outcome: "lost_claim", compacted: false, reason: "lost_claim" };
  }
  return { outcome: "committed", compacted: true, boundary: finalized.boundary, summary, throughSeq };
}
