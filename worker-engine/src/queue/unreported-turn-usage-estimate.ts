/**
 * Token usage for a turn its provider never reported — recorded as an estimate.
 *
 * Cursor reports a turn's tokens only on its terminal `result` record
 * (providers/cursor/event-mapper.ts). The pinned cursor-agent learns them from
 * Cursor's server only when the turn ends, prints them on no earlier record, and
 * prints no `result` when it is cancelled. So a turn that ends first — the user's
 * Stop above all, but equally a crash, timeout or budget pause — has no usage at
 * all. Cursor's Admin API cannot fill the gap: its events carry no request or
 * session id, and every Studio turn runs under one service account.
 *
 * The siblings have no such gap. Claude and Codex report a running total that
 * their next turn diffs, so the calls a stopped turn finished are billed there
 * (providers/cumulative-usage-delta.ts); OpenCode reports usage after every model
 * call, and the loop keeps those calls when the turn ends without a terminal
 * event (agent/loop.ts).
 *
 * A child agent on Cursor (an Agent Fusion participant or a `run_agent` call)
 * has the same gap and gets the same estimate, under its own billing occurrence
 * key, from the transcript the child runner kept of its one fresh session
 * (agent/agent-call/child-transcript-sizes.ts, queue/cursor-fusion-worker.ts).
 *
 * Such a turn gets one usage row whose token counts Studio estimates from the
 * transcript it stored, at the context meter's chars-per-token ratio:
 * - output: the turn's own root assistant text, thinking and tool calls;
 * - input: one request per model call, each the size of the conversation the
 *   model was sent — every root context row up to that call, since the newest
 *   compaction boundary (the auto-compaction estimate, agent/compaction/
 *   auto-compact-trigger.ts). A model call is a run of output that opens the
 *   turn or follows a tool result.
 * Cursor's own system prompt and cache hits are invisible here, so this is a
 * rough figure, not a count. It is recorded at $0 (`local_estimate`, marked
 * `usage_estimate` on the row): Studio never charges a text-derived estimate
 * (sandbox/proxy/sandbox-llm-usage-recorder.ts). The row makes the unreported
 * usage visible and measurable; it is neither billed nor session-budget spend.
 *
 * A turn with no streamed output has no evidence that a model call ran, so it
 * gets no row. A root row takes the root occurrence key of its own user
 * message, and Cursor's next turn reports only its own tokens, so the resend
 * turn never counts these again. A child row takes the child's billing key,
 * which a Cursor child claims once, and is written only when that run
 * reported nothing.
 */

import {
  TRANSCRIPT_CHARS_PER_TOKEN,
  TRANSCRIPT_CONTEXT_MESSAGE_TYPES,
} from "@/agent/compaction/auto-compact-trigger.ts";
import type { PgPool } from "@/db/pool.ts";
import type { CostAggregator, UsageContext } from "@/monitoring/cost-aggregator.ts";
import { TURN_TOKEN_PRICING, UNREPORTED_TURN_USAGE_ESTIMATE } from "@/monitoring/token-usage-attempt.ts";
import type { Logger } from "@/shared/logger.ts";
import type { AgentProviderId } from "@/shared/types/events.ts";

/**
 * Providers whose usage arrives only when the turn ends. Named, so a new
 * provider is excluded until its own stopped-turn usage has been examined:
 * Claude and Codex report a running total, OpenCode per model call.
 *
 * The same set decides child agents, where the reasons differ. Claude and
 * OpenCode children stream usage per model call. A Codex child reports only
 * when its CLI exits and its fresh session is never resumed, so no running
 * total carries a stopped child's work; its Studio-funded requests are
 * observed instead by Studio's model broker (Vercel Sandbox, DigitalOcean
 * runtime), and a stopped Codex child on the host runtime records nothing.
 */
const TURN_END_ONLY_USAGE_PROVIDERS: ReadonlySet<AgentProviderId> = new Set(["cursor"]);

export function reportsUsageOnlyAtTurnEnd(provider: AgentProviderId): boolean {
  return TURN_END_ONLY_USAGE_PROVIDERS.has(provider);
}

/** Rows the model itself produced. */
const OUTPUT_MESSAGE_TYPES: ReadonlySet<string> = new Set(["message", "thinking", "tool_use"]);
const CONTEXT_MESSAGE_TYPES: ReadonlySet<string> = new Set(TRANSCRIPT_CONTEXT_MESSAGE_TYPES);

/** One transcript row (the root's stored, or a child's kept), by size only. */
export interface TranscriptSizeRow {
  seq: number;
  role: string;
  messageType: string;
  /** Root: `char_length(content::text)`, as the auto-compaction estimate measures it. */
  chars: number;
}

/**
 * A transcript by size, ordered by `seq`, starting no later than both the
 * turn's user message (`turnSeq`) and the newest compaction boundary
 * (`contextFromSeq`).
 */
export interface TurnTranscriptSizes {
  rows: TranscriptSizeRow[];
  turnSeq: number;
  contextFromSeq: number;
}

export interface UnreportedTurnUsageEstimate {
  inputTokens: number;
  outputTokens: number;
  modelCalls: number;
}

/** Estimate a turn's usage from its transcript. Null when the turn produced no model output. */
export function estimateUnreportedTurnUsage(input: Readonly<TurnTranscriptSizes>): UnreportedTurnUsageEstimate | null {
  let contextChars = 0;
  let inputChars = 0;
  let outputChars = 0;
  let modelCalls = 0;
  let awaitingCall = true;
  for (const row of input.rows) {
    const inTurn = row.seq > input.turnSeq;
    // The next user message opens the next turn.
    if (inTurn && row.role === "user" && row.messageType === "message") break;
    if (inTurn && row.role === "assistant" && OUTPUT_MESSAGE_TYPES.has(row.messageType)) {
      if (awaitingCall) {
        modelCalls += 1;
        inputChars += contextChars;
        awaitingCall = false;
      }
      outputChars += row.chars;
    }
    if (inTurn && row.messageType === "tool_result") awaitingCall = true;
    if (row.seq >= input.contextFromSeq && CONTEXT_MESSAGE_TYPES.has(row.messageType)) {
      contextChars += row.chars;
    }
  }
  if (modelCalls === 0) return null;
  return {
    inputTokens: Math.ceil(inputChars / TRANSCRIPT_CHARS_PER_TOKEN),
    outputTokens: Math.ceil(outputChars / TRANSCRIPT_CHARS_PER_TOKEN),
    modelCalls,
  };
}

function toNumber(value: number | string | null | undefined): number {
  const parsed = typeof value === "number" ? value : Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * The stored transcript sizes the estimate reads: every root-agent row from the
 * earlier of the turn's user message and the newest compaction boundary. A
 * sub-agent's rows are neither the root's output nor its conversation. Null
 * when the turn's user message is not stored.
 */
export async function loadTurnTranscriptSizes(
  pool: Pick<PgPool, "query">,
  sessionId: string,
  turnId: string,
): Promise<TurnTranscriptSizes | null> {
  const bounds = await pool.query<{ turn_seq: number | string | null; boundary_seq: number | string | null }>(
    `SELECT (SELECT seq FROM agent_messages WHERE session_id = $1 AND id = $2::uuid) AS turn_seq,
            COALESCE((SELECT seq
                        FROM agent_messages
                       WHERE session_id = $1 AND message_type = 'compact_boundary'
                       ORDER BY seq DESC
                       LIMIT 1), 0) AS boundary_seq`,
    [sessionId, turnId],
  );
  const turnSeqValue = bounds.rows[0]?.turn_seq;
  if (turnSeqValue === null || turnSeqValue === undefined) return null;
  const turnSeq = toNumber(turnSeqValue);
  const contextFromSeq = toNumber(bounds.rows[0]?.boundary_seq);
  const result = await pool.query<{
    seq: number | string;
    role: string;
    message_type: string;
    chars: number | string | null;
  }>(
    `SELECT seq, role, message_type, char_length(content::text) AS chars
       FROM agent_messages
      WHERE session_id = $1 AND seq >= $2 AND subagent_id IS NULL
      ORDER BY seq`,
    [sessionId, Math.min(turnSeq, contextFromSeq)],
  );
  return {
    rows: result.rows.map((row) => ({
      seq: toNumber(row.seq),
      role: row.role,
      messageType: row.message_type,
      chars: toNumber(row.chars),
    })),
    turnSeq,
    contextFromSeq,
  };
}

/**
 * Record the estimate as the turn's usage row at $0, under `occurrenceKey`: the
 * root's, or a child's billing key. Best-effort: the row is evidence, not a
 * charge, so a failed read or write logs and never changes how the turn
 * settles (a Stop must still read as stopped, not failed).
 */
export async function recordUnreportedTurnUsageEstimate(input: {
  /** The root's stored transcript, or the one a child runner kept. */
  transcript: () => Promise<TurnTranscriptSizes | null>;
  costAggregator: Pick<CostAggregator, "recordTokenUsageAttempt">;
  sessionId: string;
  turnId: string;
  attemptIndex: number;
  occurrenceKey: string;
  model: string;
  usageContext: UsageContext;
  log: Pick<Logger, "info" | "warn">;
}): Promise<UnreportedTurnUsageEstimate | null> {
  try {
    const transcript = await input.transcript();
    const estimate = transcript ? estimateUnreportedTurnUsage(transcript) : null;
    if (!estimate) {
      input.log.info("turn ended without reported usage or streamed output; no usage estimate", {
        session_id: input.sessionId,
        turn_id: input.turnId,
        occurrence_key: input.occurrenceKey,
      });
      return null;
    }
    await input.costAggregator.recordTokenUsageAttempt(
      input.sessionId,
      input.model,
      estimate.inputTokens,
      estimate.outputTokens,
      input.usageContext,
      0,
      0,
      0,
      { model_calls: estimate.modelCalls, chars_per_token: TRANSCRIPT_CHARS_PER_TOKEN },
      {
        messageId: input.turnId,
        attemptIndex: input.attemptIndex,
        occurrenceKey: input.occurrenceKey,
        pricing: TURN_TOKEN_PRICING,
        usageEstimate: UNREPORTED_TURN_USAGE_ESTIMATE,
      },
    );
    return estimate;
  } catch (error) {
    input.log.warn("unreported turn usage estimate was not recorded", {
      session_id: input.sessionId,
      turn_id: input.turnId,
      occurrence_key: input.occurrenceKey,
      error: String(error),
    });
    return null;
  }
}
