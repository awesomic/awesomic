import { randomUUID } from "node:crypto";
import type { AgentSession } from "@/agent/session.ts";
import { claimNonceFromOptions } from "@/agent/session-finalize.ts";
import type { Logger } from "@/shared/logger.ts";
import {
  AGENT_SESSION_COMPACTING_STATUS,
  type AgentEventEnvelope,
  type AgentSessionStatus,
  type AgentTurnFailureCause,
} from "@/shared/types/events.ts";
import { readAbortedAttemptEvidence } from "./consecutive-failure-evidence.ts";
import { settleTurnTerminally, type TurnTerminalSettlementContext } from "./terminal-session-settlement.ts";

/** Everything the runaway guard needs to finalize a capped session. */
export interface RunawayCapDecision {
  /** User-visible prose on the terminal stop row. */
  reason: string;
  /** Structured cause for the stop row, absent when nothing attributed it. */
  causeCode?: AgentTurnFailureCause;
  /**
   * Every distinct cause the aborted attempts recorded, oldest first. The row
   * can carry only the last one; a streak whose attempts disagreed is a
   * different incident from one that failed the same way three times, and this
   * is where that difference stays readable to an operator.
   */
  abortedAttemptCauses: AgentTurnFailureCause[];
}

export interface RunawayCapInput {
  sessionId: string;
  /** The consecutive-failure cap tripped, as opposed to the absolute turn ceiling. */
  failureCapped: boolean;
  /** The breaker's own streak length — also the bound on how far back evidence is read. */
  failureCount: number;
  maxSessionTurns: number;
  loadMessages: (sessionId: string) => Promise<readonly AgentEventEnvelope[]>;
  log: Pick<Logger, "warn">;
}

/**
 * Decide what the runaway guard's terminal stop row says and carries.
 *
 * Extracted from `agent-worker.ts` so the guard's evidence concern lives beside
 * the reducer it uses instead of inside the turn loop. It takes its loader and
 * logger as parameters, so it is exercised directly without a worker, a queue,
 * or a database.
 *
 * Only the turn ceiling maps to a closed cause. The failure cap's own prose is
 * specific about WHAT happened and silent about WHY, and it is the terminal,
 * user-visible record of the incident: the designer is told to try again with
 * nothing to suggest that trying again will do anything different, and the
 * error KPI counts it unattributed. Production 2026-08-13 (#1870) measured that
 * on every breaker row in five days, while the attempts underneath each
 * recorded `provider_replay_refused`.
 *
 * So the cause is read back off the aborted attempts' own error rows (or, for
 * a pre-run failure, its attempt marker) rather than invented here. Nothing is guessed: an unattributed streak still stops at
 * `undefined`.
 *
 * The transcript is loaded once, and only when the breaker actually trips —
 * three times in five days on Production — so a single full read is cheaper
 * than the durable bookkeeping the alternative would need. A read failure
 * degrades to no evidence rather than propagating: the guard exists to stop an
 * expensive re-run loop, and attribution must never be the reason a runaway
 * session keeps running.
 */
export async function decideRunawayCap(input: RunawayCapInput): Promise<RunawayCapDecision> {
  if (!input.failureCapped) {
    return {
      reason: `stopped after reaching the ${input.maxSessionTurns}-turn limit`,
      causeCode: "turn_limit_reached",
      abortedAttemptCauses: [],
    };
  }
  const reason = `stopped after ${input.failureCount} consecutive failed attempts`;
  let evidence: ReturnType<typeof readAbortedAttemptEvidence> = { distinctCauses: [] };
  try {
    evidence = readAbortedAttemptEvidence(await input.loadMessages(input.sessionId), input.failureCount);
  } catch (err) {
    input.log.warn("failed to read aborted attempt causes", {
      session_id: input.sessionId,
      error: String(err),
    });
  }
  return {
    reason,
    ...(evidence.causeCode ? { causeCode: evidence.causeCode } : {}),
    abortedAttemptCauses: evidence.distinctCauses,
  };
}

/**
 * The two rows a capped session ends on: a recoverable error carrying the
 * decision's prose and cause, then the terminal `error` lifecycle so the UI
 * shows why it stopped. Returned in persist order, oldest seq first.
 *
 * The cause rides the structured field only. The repo's rule is that no cause
 * value may render its enum identifier to a user, and this message is
 * user-visible by construction — the chat card turns the field into copy.
 */
export function buildRunawayCapEnvelopes(input: {
  sessionId: string;
  /** Highest seq already persisted for the session. */
  startSeq: number;
  cap: Pick<RunawayCapDecision, "reason" | "causeCode">;
  now?: Date;
}): [AgentEventEnvelope, AgentEventEnvelope] {
  const created_at = input.now ?? new Date();
  const error: AgentEventEnvelope = {
    id: randomUUID(),
    session_id: input.sessionId,
    seq: input.startSeq + 1,
    role: "system",
    message_type: "error",
    content: {
      type: "error",
      message: `This generation was stopped automatically — ${input.cap.reason}. Send a new message to try again.`,
      recoverable: true,
      ...(input.cap.causeCode ? { cause_code: input.cap.causeCode } : {}),
    },
    parent_id: null,
    subagent_id: null,
    created_at,
  };
  return [
    error,
    {
      ...error,
      id: randomUUID(),
      seq: input.startSeq + 2,
      message_type: "lifecycle",
      content: { type: "lifecycle", status: "error" },
    },
  ];
}

/**
 * Every status the guard may archive from — all but `archived` itself, named so a status added
 * later fails closed instead of being archived unseen.
 */
const RUNAWAY_ARCHIVABLE_STATUSES = [
  "idle",
  "awaiting_user",
  "interrupted",
  "error",
  "queued",
  "running",
  AGENT_SESSION_COMPACTING_STATUS,
] as const satisfies readonly AgentSessionStatus[];

/**
 * Archive a session the guard capped, once. Archived is the re-run-proof terminal state —
 * getOrCreate / claim skip it, so the next user message starts fresh.
 *
 * The decision is the session's own counters, read before this delivery claims the chat, so the
 * settlement does not ask the delivery to own the latest user turn: a queued follow-up or
 * project-chat post has no user row until its turn starts, and the guard never starts it. It is
 * fenced instead on the claim the guard observed, so a newer claim (a person's message that took
 * the chat meanwhile) or an archive that already landed wins and nothing is written twice.
 * Returns whether the job may be acknowledged.
 */
export async function settleRunawayCap(
  context: TurnTerminalSettlementContext,
  input: {
    session: Pick<AgentSession, "id" | "task_id" | "provider_options">;
    turnId: string;
    cap: Pick<RunawayCapDecision, "reason" | "causeCode">;
    archive: () => Promise<void>;
  },
): Promise<boolean> {
  const sessionId = input.session.id;
  const settlement = await settleTurnTerminally(context, {
    kind: "runaway_archive",
    turnId: input.turnId,
    sessionId,
    taskId: input.session.task_id,
    claimFence: {
      statuses: RUNAWAY_ARCHIVABLE_STATUSES,
      claimNonce: claimNonceFromOptions(input.session.provider_options),
    },
    archiveDeferredCompaction: input.archive,
    // The atomic terminal appender allocates the sequence itself, so the envelope builder never
    // aims at a sequence another writer already owns.
    buildEnvelopes: async () => buildRunawayCapEnvelopes({ sessionId, startSeq: 0, cap: input.cap }),
  });
  return settlement.ackSafe;
}
