import { syncLegacyTaskWorkItem } from "@/tasks/work-item-dual-write.ts";
/**
 * Agent session store — DB persistence for the v2 agent loop.
 *
 * Wraps `agent_sessions` (one active row per task/provider) and
 * `agent_messages` (one row per conversation step). The API surface stays
 * small on purpose:
 *
 *   * `getOrCreate({ taskId, provider, cwdPath })` — idempotent for the
 *     current provider and canonical cwd. If either authority changes,
 *     archive it and create a fresh provider session. Context crosses the
 *     boundary through files in cwd, not SDK resume.
 *   * `claimAgentSessionForTurn(...)` — transactionally resolve/create the
 *     active row and flip it to `queued` before the API enqueues a turn
 *     (the double-submit lock). The worker promotes `queued` → `running`
 *     on pickup so a turn waiting behind another generation isn't shown as
 *     actively executing (P1-5).
 *   * `setStatus(id, status)` — flip the lifecycle column atomically and
 *     bump `updated_at`. Used by the API layer to gate `/agent/message`
 *     against concurrent turns.
 *   * `updateProviderSessionId(id, providerSessionId)` — persist the
 *     provider-native session/thread id so the next turn resumes the
 *     conversation.
 *   * `appendMessage(envelope)` — insert one envelope; ON CONFLICT
 *     (session_id, seq) DO NOTHING makes replay idempotent.
 *   * `loadMessages(sessionId, afterSeq, limit)` — replay support for SSE
 *     resume. Strictly greater than `afterSeq` (matches the seq-watermark
 *     contract in `providers/seq-watermark.ts`).
 *   * `loadMessage(sessionId, messageId)` — ownership-safe targeted lookup
 *     for a message already bound to an authenticated session.
 *   * `latestSeq(sessionId)` — used by the events mapper to initialise
 *     the per-turn seq counter (`newMapContext(sessionId, latestSeq)`).
 */

import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import {
  PROVIDER_SESSION_MODEL_OPTION,
  providerSessionModelFromOptions,
  shouldResetClaudeProviderSession,
} from "@/agent/claude-provider-session-policy.ts";
import type { AgentSessionPurpose } from "@/agent/execution-profile.ts";
import { RUNTIME_CAPABILITY_PROMPT_DIGEST_OPTION } from "@/agent/runtime-capabilities.ts";
import {
  AGENT_SESSION_STOP_GENERATION_PROVIDER_OPTION,
  AGENT_SESSION_STOP_SEQ_PROVIDER_OPTION,
  AGENT_SESSION_TURN_CLAIM_PROVIDER_OPTION,
  type AgentSessionClaimFence,
  type AgentSessionStartFence,
  finalizePushTerminalTransition,
  finalizeSessionAndTask,
  finalizeSessionAndTaskWithMessage,
  type ProviderHealthObservation,
  type PushTerminalOutcome,
  type PushTerminalTransition,
  stopGenerationFromOptions,
} from "@/agent/session-finalize.ts";
import { USER_TURN_MESSAGE_TYPES } from "@/agent/user-turn-message-types.ts";

export { AGENT_SESSION_STOP_GENERATION_PROVIDER_OPTION, AGENT_SESSION_TURN_CLAIM_PROVIDER_OPTION };

import { type AgentMessageRow, rowToEnvelope } from "@/agent/session-message-row.ts";
import {
  AGENT_SESSION_TURN_CLAIM_MESSAGE_ID_PROVIDER_OPTION,
  createTerminalSessionStore,
  providerOptionString,
  type TerminalBundleSettlementInput,
  type TerminalBundleSettlementReceipt,
  type TerminalMessageInput,
  type TerminalMessagePersistence,
} from "@/agent/session-terminal.ts";

import { lockAgentSessionWorkspaceAuthority } from "@/agent/session-workspace-authority.ts";
import { TASK_FIRST_TURN_SQL } from "@/agent/task-billing-hold.ts";
import { agentSessionStatusToTaskStatus } from "@/agent/task-status-sync.ts";
import { serializeJsonbContent } from "@/agent/transcript-media.ts";
import type { TurnTimingMetadata } from "@/agent/turn-timing.ts";
import { accountWriteEligibleUserSql } from "@/db/account-write-eligibility.ts";
import { withDbRetry } from "@/db/db-retry.ts";
import type { PgPool } from "@/db/pool.ts";
import { claimHumanBriefForTurn, moveHumanBriefToSession } from "@/marketplace/brief-session-pointer.ts";
import { assertAgentTaskSource, type TaskSource } from "@/marketplace/source-guard.ts";
import { ConflictError, DatabaseError, isValidUUID, NotFoundError, WorkerError } from "@/shared/index.ts";
import {
  AGENT_SESSION_COMPACTING_STATUS,
  type AgentEventEnvelope,
  type AgentProviderId,
  type AgentSessionStatus,
  CONTEXT_COMPACTION_ERROR_CODES,
  type ContextCompactionErrorReason,
} from "@/shared/types/events.ts";
import { ProjectWorkspaceRolloutAdmissionError } from "@/workspace-rollout/workspace-project-rollout-state.ts";

export {
  AGENT_SESSION_TURN_CLAIM_MESSAGE_ID_PROVIDER_OPTION,
  appendTerminalMessagesInTransaction,
  type TerminalBundleSettlementInput,
  type TerminalBundleSettlementReceipt,
  type TerminalMessageInput,
  type TerminalMessagePersistence,
} from "@/agent/session-terminal.ts";

/**
 * The task status a freshly-claimed session maps to. A claim flips the
 * session to `queued` (the double-submit lock; the worker promotes it to
 * `running` on pickup — P1-5). Sourced from the mapper so the
 * claim-transaction write can't drift from the rest of the lifecycle sync
 * (task-status-sync.ts) — `queued` maps to the same in-progress task status
 * as `running`.
 */
const TASK_STATUS_CLAIMED = agentSessionStatusToTaskStatus("queued");
/**
 * The person whose trial admission owns a queued claim before its first user
 * message becomes durable. It closes the first-message race without treating
 * the task creator as the turn's payer on a shared task.
 */
const AGENT_SESSION_TRIAL_ADMISSION_USER_ID_PROVIDER_OPTION = "studio_trial_admission_user_id";
/**
 * The claim's task-status mirror. Releasing a billing hold clears `hold_reason` in the
 * same write, which `chk_tasks_hold_reason` requires for any status but On hold.
 */
const CLAIM_TASK_STATUS_SQL = `UPDATE tasks
    SET status = $1,
        hold_reason = CASE WHEN $3::boolean THEN NULL ELSE hold_reason END,
        updated_at = now()
  WHERE id = $2 AND (status <> $1 OR ($3::boolean AND hold_reason IS NOT NULL))`;
/** Consecutive failed turns allowed before fresh user intent gets a new session epoch. */
export const AGENT_SESSION_FAILURE_LIMIT = 3;
export const SESSION_REPLACEMENT_REASONS = {
  providerChanged: "provider_changed",
  failureLimitReached: "failure_limit_reached",
} as const;
export type AgentSessionReplacementReason =
  (typeof SESSION_REPLACEMENT_REASONS)[keyof typeof SESSION_REPLACEMENT_REASONS];
/**
 * Private persisted generation marker for route-side claim cleanup. Successful
 * enqueue leaves it inert; the next claim overwrites it with a fresh nonce.
 */
/** Execution core that created the currently persisted provider-native session id. */
export const PROVIDER_SESSION_CORE_OPTION = "studio_provider_session_core";
export function agentSessionStopGeneration(session: Pick<AgentSession, "provider_options">): number {
  return stopGenerationFromOptions(session.provider_options);
}
export type ProviderSessionCore = "classic" | "thin";

/** Maximum tolerated lag for session-list recency while message rows stream. */
export const LAST_MESSAGE_AT_DEBOUNCE_MS = 1_000;
const PROVIDER_CHANGED_COMPACTION_MESSAGE =
  "Scheduled context compaction expired because the conversation provider changed.";
const FAILURE_LIMIT_COMPACTION_MESSAGE =
  "Scheduled context compaction expired because the failed session reached its retry limit.";
const FAILURE_LIMIT_COMPACTION_REASON = "session_archived" satisfies ContextCompactionErrorReason;
export const COMPACTION_REQUEST_ID_SQL = `to_char(compact_requested_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

function userAuthorIdForDeletionFence(envelope: AgentEventEnvelope): string | null {
  // An answer to an agent's question is authored by the person too.
  if (envelope.role !== "user" || !(USER_TURN_MESSAGE_TYPES as readonly string[]).includes(envelope.message_type)) {
    return null;
  }
  const author = "author" in envelope.content ? envelope.content.author : null;
  if (!author || typeof author !== "object" || !("id" in author)) return null;
  const id = author.id;
  return typeof id === "string" && isValidUUID(id) ? id : null;
}

export interface AgentSession {
  id: string;
  task_id: string;
  provider: AgentProviderId;
  provider_session_id: string | null;
  provider_options: Record<string, unknown>;
  cwd_path: string;
  status: AgentSessionStatus;
  created_at: Date;
  updated_at: Date;
  last_message_at: Date | null;
  /** Consecutive failed turns since the last success — drives the retry cap. */
  failure_count: number;
  /** Total turns ever run for this session — drives the absolute turn ceiling. */
  turn_count: number;
  /**
   * Last cumulative usage snapshot for the active provider session. Codex and
   * Claude report running totals per turn; the worker diffs against this to
   * record per-turn deltas (providers/cumulative-usage-delta.ts). The column
   * keeps its original Codex-era name. Null for a never-run session.
   */
  codex_usage_cumulative: Record<string, unknown> | null;
  requested_model?: string | null;
  purpose?: AgentSessionPurpose;
}

export interface AgentSessionStore {
  /**
   * Non-live session provisioning. Provider turns must use
   * claimAgentSessionForTurn so a committed provider-switch expiry can be
   * published immediately; this path still persists the same atomic expiry for
   * replay if a provisioning caller changes providers.
   */
  getOrCreate(params: { taskId: string; provider: AgentProviderId; cwdPath: string }): Promise<AgentSession>;
  getById(id: string): Promise<AgentSession | null>;
  getByTask(taskId: string): Promise<AgentSession | null>;
  setStatus(id: string, status: AgentSessionStatus): Promise<void>;
  /** Record one Stop press: its count and the seq it landed at (see session-finalize.ts). */
  recordStop?(id: string): Promise<void>;
  finalizeWithTask?(
    sessionId: string,
    taskId: string,
    status: AgentSessionStatus,
    opts?: {
      onlyIfInFlight?: boolean;
      providerObservation?: ProviderHealthObservation;
      startFence?: AgentSessionStartFence;
      claimFence?: AgentSessionClaimFence;
    },
  ): Promise<{ flipped: boolean }>;
  finalizeWithTaskAndMessage?(
    sessionId: string,
    taskId: string,
    status: AgentSessionStatus,
    lifecycle: AgentEventEnvelope,
    opts?: {
      onlyIfInFlight?: boolean;
      providerObservation?: ProviderHealthObservation;
      expectedStatus?: AgentSessionStatus;
      expectedClaimNonce?: string | null;
    },
  ): Promise<{ flipped: boolean; envelope: AgentEventEnvelope }>;
  finalizePushTerminalTransition?(
    sessionId: string,
    taskId: string,
    outcome: PushTerminalOutcome,
    opts?: { providerObservation?: ProviderHealthObservation; lastMessageAt?: Date },
  ): Promise<PushTerminalTransition>;
  updateProviderSessionId(
    id: string,
    providerSessionId: string | null,
    providerModel?: string,
    providerSessionCore?: ProviderSessionCore,
  ): Promise<void>;
  updateRuntimeCapabilityPromptDigest(id: string, digest: string): Promise<void>;
  /**
   * Persist the latest cumulative usage snapshot for the active provider session
   * so the next turn can record a per-turn delta (providers/cumulative-usage-delta.ts).
   */
  updateCodexUsageCumulative(id: string, cumulative: Record<string, unknown>): Promise<void>;
  /** Last provider CLI run diagnostic under provider_options.cli_run_diagnostics. */
  updateCliRunDiagnostics?(id: string, diagnostic: Record<string, unknown>): Promise<void>;
  /**
   * Persist the turn's observed provider context size (loop.ts
   * turnContextTokens) for the auto-compaction trigger. Optional and
   * best-effort: the trigger falls back to its usage-sum proxy without it.
   *
   * `null` is an explicit "this turn produced no measurement" and CLEARS the
   * stored value. Leaving the previous turn's number in place would keep it
   * looking fresh — freshness is measured against the last compaction, not
   * against turns — so the trigger would keep sizing a grown transcript by a
   * stale, smaller observation instead of falling back to the proxy.
   */
  updateLastContextTokens?(id: string, tokens: number | null): Promise<void>;
  appendMessage(envelope: AgentEventEnvelope): Promise<void>;
  /** Atomically allocate tail sequences and persist one idempotent terminal group. */
  appendTerminalMessages?(
    turnId: string,
    messages: readonly TerminalMessageInput[],
  ): Promise<readonly TerminalMessagePersistence[]>;
  /** Commit one terminal transcript bundle and its session/task transition under the same row lock. */
  settleTerminalBundle?(input: TerminalBundleSettlementInput): Promise<TerminalBundleSettlementReceipt>;
  /** Insert one exact envelope and report whether this caller won durability. */
  appendMessageIfAbsent?(envelope: AgentEventEnvelope): Promise<"inserted" | "exact_existing" | "conflict">;
  /**
   * Add final timing telemetry to one already-persisted lifecycle row without
   * changing its id, seq, status, or usage. Returns false for a mismatched row.
   */
  updateLifecycleTiming(sessionId: string, messageId: string, timing: TurnTimingMetadata): Promise<boolean>;
  loadMessage?(sessionId: string, messageId: string): Promise<AgentEventEnvelope | null>;
  loadMessages(sessionId: string, afterSeq?: number, limit?: number): Promise<AgentEventEnvelope[]>;
  latestSeq(sessionId: string): Promise<number>;
  /**
   * Record a finished turn: always bump `turn_count`; bump `failure_count` on
   * failure or reset it to 0 on success. Used by the agent-worker's runaway
   * guard (retry cap + turn ceiling). Returns the post-update counters.
   */
  recordTurnOutcome(id: string, outcome: { failed: boolean }): Promise<{ failureCount: number; turnCount: number }>;
}

export interface AgentSessionRow {
  id: string;
  task_id: string;
  provider: string;
  provider_session_id: string | null;
  provider_options: unknown;
  cwd_path: string;
  status: string;
  created_at: Date;
  updated_at: Date;
  last_message_at: Date | null;
  failure_count: number;
  turn_count: number;
  codex_usage_cumulative?: unknown;
  requested_model?: string | null;
  compact_requested_at?: string | null;
  purpose?: AgentSessionPurpose;
}

export interface AgentSessionTurnClaimToken {
  taskId: string;
  sessionId: string;
  claimNonce: string;
  /** Stable user message id that owns this claim. */
  turnId: string;
  priorTaskStatus: string;
  /** The billing hold a Start task claim cleared, put back with the status on release. */
  priorHoldReason?: string | null;
  priorSessionStatus: AgentSessionStatus | null;
  /** Exact provider continuity restored if route preparation fails before enqueue. */
  priorProviderState?: { providerSessionId: string | null; providerOptions: Record<string, unknown> } | null;
}

export interface AgentSessionTurnClaimReleaseOptions {
  /** Delete route-persisted envelopes and prompt bindings before restoring the claim. */
  fromMessageSeq?: number | null;
}

export class AgentSessionMustReuseMismatchError extends WorkerError {
  constructor() {
    super("The required agent session cannot be reused for this turn", "AGENT_SESSION_MUST_REUSE_MISMATCH", 409);
  }
}

export type AgentSessionTurnClaim =
  | {
      session: AgentSession;
      alreadyRunning: true;
      releaseToken: null;
      /** Durable expiry row committed while an old provider session was archived. */
      expiredCompactionEvent: AgentEventEnvelope | null;
    }
  | {
      session: AgentSession;
      alreadyRunning: false;
      releaseToken: AgentSessionTurnClaimToken;
      /** Durable expiry row committed while an old provider session was archived. */
      expiredCompactionEvent: AgentEventEnvelope | null;
    };

export function agentSessionRowToSession(row: AgentSessionRow): AgentSession {
  const rawOptions = row.provider_options;
  const providerOptions =
    typeof rawOptions === "string"
      ? (JSON.parse(rawOptions) as Record<string, unknown>)
      : ((rawOptions ?? {}) as Record<string, unknown>);
  return {
    id: row.id,
    task_id: row.task_id,
    provider: row.provider as AgentProviderId,
    provider_session_id: row.provider_session_id,
    provider_options: providerOptions,
    cwd_path: row.cwd_path,
    status: row.status as AgentSessionStatus,
    created_at: row.created_at,
    updated_at: row.updated_at,
    last_message_at: row.last_message_at,
    failure_count: row.failure_count ?? 0,
    turn_count: row.turn_count ?? 0,
    codex_usage_cumulative: parseCodexUsageCumulative(row.codex_usage_cumulative),
    requested_model: row.requested_model ?? null,
    purpose: row.purpose ?? "task_execution",
  };
}

export function hasAgentSessionReachedFailureLimit(
  session: Pick<AgentSessionRow, "status" | "failure_count">,
): boolean {
  return session.status === "error" && session.failure_count >= AGENT_SESSION_FAILURE_LIMIT;
}

/** JSONB guard: Bun.sql/pg may return JSONB as an object or a string (§4 #12). */
function parseCodexUsageCumulative(raw: unknown): Record<string, unknown> | null {
  if (raw == null) return null;
  const value = typeof raw === "string" ? (JSON.parse(raw) as unknown) : raw;
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

export async function archiveProviderSession(
  client: PoolClient,
  active: AgentSessionRow,
  replacementReason: AgentSessionReplacementReason = SESSION_REPLACEMENT_REASONS.providerChanged,
): Promise<AgentEventEnvelope | null> {
  if (!active.compact_requested_at) {
    await client.query(`UPDATE agent_sessions SET status = 'archived', updated_at = now() WHERE id = $1`, [active.id]);
    return null;
  }
  const insertedExpiry = await client.query<AgentMessageRow>(
    `INSERT INTO agent_messages (
       id, session_id, seq, role, message_type, content, parent_id, subagent_id, created_at
     )
     SELECT $2, $1, COALESCE(MAX(seq), 0) + 1, 'system', 'error', $3::jsonb, NULL, NULL, NOW()
       FROM agent_messages
      WHERE session_id = $1
    RETURNING id, session_id, seq, role, message_type, content, parent_id, subagent_id, created_at`,
    [
      active.id,
      randomUUID(),
      serializeJsonbContent({
        type: "error",
        message:
          replacementReason === SESSION_REPLACEMENT_REASONS.providerChanged
            ? PROVIDER_CHANGED_COMPACTION_MESSAGE
            : FAILURE_LIMIT_COMPACTION_MESSAGE,
        recoverable: true,
        code: CONTEXT_COMPACTION_ERROR_CODES.expired,
        requestId: active.compact_requested_at,
        reason:
          replacementReason === SESSION_REPLACEMENT_REASONS.providerChanged
            ? SESSION_REPLACEMENT_REASONS.providerChanged
            : FAILURE_LIMIT_COMPACTION_REASON,
        turnContinued: true,
      }),
    ],
  );
  const expiryRow = insertedExpiry.rows[0];
  if (!expiryRow) {
    throw new DatabaseError(`Compaction expiry insert returned no row for agent_session ${active.id}`);
  }
  const archived = await client.query<{ id: string }>(
    `UPDATE agent_sessions
        SET status = 'archived',
            compact_requested_at = NULL,
            updated_at = now()
      WHERE id = $1
        AND compact_requested_at = $2::timestamptz
    RETURNING id`,
    [active.id, active.compact_requested_at],
  );
  if (!archived.rows[0]) {
    throw new DatabaseError(`Compaction expiry lost ownership for agent_session ${active.id}`);
  }
  return rowToEnvelope(expiryRow);
}

export async function claimAgentSessionForTurn(
  pool: PgPool,
  {
    taskId,
    provider,
    cwdPath,
    artifactsRoot,
    requestedModel,
    mustReuseSessionId,
    turnId,
    purpose = "task_execution",
    releaseBillingHold = false,
    trialAdmissionUserId,
    requireFirstTurn = false,
  }: {
    taskId: string;
    provider: AgentProviderId;
    cwdPath: string;
    /** Artifact root used to derive project workspace authority under the project lock. */
    artifactsRoot?: string;
    requestedModel?: string | null;
    /** Refuse any archive/create replacement; used by exact-session eligibility flows. */
    mustReuseSessionId?: string;
    /** Stable user message id that owns this queued claim. */
    turnId: string;
    purpose?: AgentSessionPurpose;
    /**
     * Start task only: take a task on billing hold and clear the hold in this claim's
     * transaction, so the release and the queued turn are one step.
     */
    releaseBillingHold?: boolean;
    /** Actor whose free-trial turn must be admitted under the user lock. */
    trialAdmissionUserId?: string;
    /**
     * The brief planner's build only: this turn must be the task's first one.
     * The check is taken under the task's row lock, which this claim already
     * holds, so a build and another device's send cannot both pass.
     */
    requireFirstTurn?: boolean;
  },
): Promise<AgentSessionTurnClaim> {
  const client = await pool.connect();
  let transactionClosed = false;
  try {
    await client.query("BEGIN");
    // A Talent brief is Studio's to pay (migration 432), not an Agent turn: the
    // trial's one-chat gate neither applies to it nor counts it below.
    if (trialAdmissionUserId && purpose === "task_execution") {
      // Quota admission and this durable queued claim use the same user lock.
      // The session row is the reservation: once this transaction commits, a
      // second task cannot pass the trial's one-turn gate before the first
      // message has been persisted.
      //
      // A persisted user message is the durable billing identity. Before that
      // first message exists, the claim stores its admitted person on the
      // session itself. This keeps concurrent first messages serialized without
      // using task ownership as a proxy: collaborators can run a turn on a
      // shared task without blocking the task creator's separate trial turn.
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1::text))`, [trialAdmissionUserId]);
      const trial = await client.query<{ active: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM user_agent_trials
            WHERE user_id = $1::uuid AND ended_at IS NULL AND ends_at > now()
         ) AS active`,
        [trialAdmissionUserId],
      );
      if (trial.rows[0]?.active === true) {
        const other = await client.query<{ id: string }>(
          `SELECT s.id
             FROM agent_sessions s
            WHERE s.status IN ('queued', 'running')
              AND s.purpose = 'task_execution'
              AND s.task_id <> $2::uuid
              AND COALESCE(
                (SELECT m.content #>> '{author,id}'
                   FROM agent_messages m
                  WHERE m.session_id = s.id
                    AND m.id::text = s.provider_options ->> $4::text
                    AND m.role = 'user'
                    AND m.message_type = 'message'
                    AND m.subagent_id IS NULL
                  LIMIT 1),
                s.provider_options ->> $3::text,
                CASE WHEN NOT s.provider_options ? $4::text THEN
                  (SELECT m.content #>> '{author,id}'
                     FROM agent_messages m
                    WHERE m.session_id = s.id
                      AND m.role = 'user'
                      AND m.message_type = 'message'
                      AND m.subagent_id IS NULL
                    ORDER BY m.seq DESC
                    LIMIT 1)
                END
              ) = $1::text
            LIMIT 1`,
          [
            trialAdmissionUserId,
            taskId,
            AGENT_SESSION_TRIAL_ADMISSION_USER_ID_PROVIDER_OPTION,
            AGENT_SESSION_TURN_CLAIM_MESSAGE_ID_PROVIDER_OPTION,
          ],
        );
        if (other.rows[0]) {
          throw new ConflictError(
            "Your free trial runs one chat at a time. Send this again when your other chat finishes, or choose a plan to run several at once.",
          );
        }
      }
    }
    const workspaceAuthority = await lockAgentSessionWorkspaceAuthority(client, {
      taskId,
      requestedCwdPath: cwdPath,
      artifactsRoot,
      purpose,
      releasesBillingHold: releaseBillingHold,
    });
    const taskRow = workspaceAuthority.task;
    const claimCwdPath = workspaceAuthority.cwdPath;

    // The brief planner's build: this turn must be the task's first one. The
    // task's row is locked above, so the check is read under the same lock the
    // claim holds and a build and another device's send cannot both pass.
    if (requireFirstTurn) {
      const first = await client.query<{ first_turn: boolean }>(`SELECT ${TASK_FIRST_TURN_SQL} AS first_turn`, [
        taskId,
      ]);
      if (first.rows[0]?.first_turn !== true) {
        throw new ConflictError("This task already has a message, so it cannot be planned");
      }
    }

    const existing = await client.query<AgentSessionRow>(
      `SELECT id, task_id, provider, provider_session_id, provider_options, cwd_path, status, created_at, updated_at, last_message_at, failure_count, turn_count, requested_model, purpose,
              CASE WHEN compact_requested_at IS NULL THEN NULL
                   ELSE ${COMPACTION_REQUEST_ID_SQL}
              END AS compact_requested_at
         FROM agent_sessions
        WHERE task_id = $1 AND status <> 'archived'
        ORDER BY created_at DESC
        LIMIT 1
        FOR UPDATE`,
      [taskId],
    );
    const active = existing.rows[0];
    if (active && (active.purpose ?? "task_execution") !== purpose) {
      throw new AgentSessionMustReuseMismatchError();
    }
    if (mustReuseSessionId && active?.id !== mustReuseSessionId) {
      throw new AgentSessionMustReuseMismatchError();
    }
    // Double-submit lock: a session that is queued (claimed, not yet picked
    // up), actively running, or awaiting a user answer is in-flight. A second
    // turn must be rejected for ALL of these — `queued` included, or the user
    // could enqueue the same task twice before the worker starts (P1-5).
    if (
      active?.status === "queued" ||
      active?.status === "running" ||
      active?.status === "awaiting_user" ||
      active?.status === AGENT_SESSION_COMPACTING_STATUS
    ) {
      if (active.cwd_path !== claimCwdPath) {
        throw new ProjectWorkspaceRolloutAdmissionError(
          null,
          "The active agent session has inconsistent workspace authority; retry after an operator repairs it",
        );
      }
      // A message queued behind a running brief turn still takes the brief: that turn can have settled
      // it `ready` before its session stops running, and an approval must not send it past the
      // message waiting here (`claimHumanBriefForTurn`). Nothing else in this claim has written.
      if (purpose === "human_briefing") {
        await claimHumanBriefForTurn(client, taskId);
        await client.query("COMMIT");
      } else {
        await client.query("ROLLBACK");
      }
      transactionClosed = true;
      return {
        session: agentSessionRowToSession(active),
        alreadyRunning: true,
        releaseToken: null,
        expiredCompactionEvent: null,
      };
    }

    // A message on a Talent brief takes the brief under the task lock: a brief approved since
    // admission refuses it, and a ready one goes back to briefing only if this claim commits.
    if (purpose === "human_briefing") await claimHumanBriefForTurn(client, taskId);

    const activeReachedFailureLimit = active ? hasAgentSessionReachedFailureLimit(active) : false;
    if (
      mustReuseSessionId &&
      (active?.provider !== provider || active.cwd_path !== claimCwdPath || activeReachedFailureLimit)
    ) {
      throw new AgentSessionMustReuseMismatchError();
    }

    const claimNonce = randomUUID();
    if (active?.provider === provider && active.cwd_path === claimCwdPath && !activeReachedFailureLimit) {
      const priorProviderOptions = agentSessionRowToSession(active).provider_options;
      const nextRequestedModel = requestedModel ?? active.requested_model ?? null;
      const providerSessionModel =
        providerSessionModelFromOptions(priorProviderOptions) ?? active.requested_model ?? null;
      const resetsProviderSession = shouldResetClaudeProviderSession({
        provider,
        providerSessionModel,
        nextModel: nextRequestedModel,
      });
      const claimedProviderOptions: Record<string, unknown> = {
        ...priorProviderOptions,
        [AGENT_SESSION_TURN_CLAIM_PROVIDER_OPTION]: claimNonce,
        [AGENT_SESSION_TURN_CLAIM_MESSAGE_ID_PROVIDER_OPTION]: turnId,
        ...(trialAdmissionUserId
          ? { [AGENT_SESSION_TRIAL_ADMISSION_USER_ID_PROVIDER_OPTION]: trialAdmissionUserId }
          : {}),
      };
      if (resetsProviderSession) delete claimedProviderOptions[PROVIDER_SESSION_MODEL_OPTION];
      // A new turn: a Stop of an earlier one must not read as this one's before its lifecycle lands.
      delete claimedProviderOptions[AGENT_SESSION_STOP_SEQ_PROVIDER_OPTION];
      const claimed = await client.query<AgentSessionRow>(
        `UPDATE agent_sessions
            SET requested_model = $2,
                provider_session_id = CASE WHEN $3::boolean THEN NULL ELSE provider_session_id END,
                provider_options = $4::jsonb,
                status = 'queued',
                updated_at = now()
          WHERE id = $1
        RETURNING id, task_id, provider, provider_session_id, provider_options, cwd_path, status, created_at, updated_at, last_message_at, failure_count, turn_count, requested_model, purpose`,
        [active.id, nextRequestedModel, resetsProviderSession, JSON.stringify(claimedProviderOptions)],
      );
      const row = claimed.rows[0];
      if (!row) throw new DatabaseError(`agent_sessions row missing after claim for task ${taskId}`);
      // Mirror the session lifecycle onto the task in the same locked
      // transaction so a freshly-claimed (queued) turn never leaves the task
      // at `draft` (P1-6). The task is already locked FOR UPDATE above.
      await client.query(CLAIM_TASK_STATUS_SQL, [TASK_STATUS_CLAIMED, taskId, releaseBillingHold]);
      await syncLegacyTaskWorkItem(client, taskId, null, { stage: true });
      await client.query("COMMIT");
      transactionClosed = true;
      return {
        session: agentSessionRowToSession(row),
        alreadyRunning: false,
        releaseToken: {
          taskId,
          sessionId: row.id,
          claimNonce,
          turnId,
          priorTaskStatus: taskRow.status,
          priorHoldReason: taskRow.holdReason,
          priorSessionStatus: active.status as AgentSessionStatus,
          priorProviderState: {
            providerSessionId: active.provider_session_id,
            providerOptions: priorProviderOptions,
          },
        },
        expiredCompactionEvent: null,
      };
    }

    let expiredCompactionEvent: AgentEventEnvelope | null = null;
    if (active) {
      expiredCompactionEvent = await archiveProviderSession(
        client,
        active,
        activeReachedFailureLimit
          ? SESSION_REPLACEMENT_REASONS.failureLimitReached
          : SESSION_REPLACEMENT_REASONS.providerChanged,
      );
    }

    const id = randomUUID();
    const inserted = await client.query<AgentSessionRow>(
      `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status, requested_model, provider_options, purpose)
         VALUES ($1, $2, $3, $4, 'queued', $5, jsonb_strip_nulls(jsonb_build_object($6::text, $7::text, $8::text, $9::text, $10::text, $11::text)), $12)
       RETURNING id, task_id, provider, provider_session_id, provider_options, cwd_path, status, created_at, updated_at, last_message_at, failure_count, turn_count, requested_model, purpose`,
      [
        id,
        taskId,
        provider,
        claimCwdPath,
        requestedModel ?? null,
        AGENT_SESSION_TURN_CLAIM_PROVIDER_OPTION,
        claimNonce,
        AGENT_SESSION_TURN_CLAIM_MESSAGE_ID_PROVIDER_OPTION,
        turnId,
        AGENT_SESSION_TRIAL_ADMISSION_USER_ID_PROVIDER_OPTION,
        trialAdmissionUserId ?? null,
        purpose,
      ],
    );
    const row = inserted.rows[0];
    if (!row) throw new DatabaseError(`agent_sessions row missing after insert for task ${taskId}`);
    // A new brief session replaces an archived one, archived here or earlier by the runaway guard.
    if (purpose === "human_briefing") await moveHumanBriefToSession(client, taskId, id);
    // Same task-status mirror as the claim branch above (P1-6).
    await client.query(CLAIM_TASK_STATUS_SQL, [TASK_STATUS_CLAIMED, taskId, releaseBillingHold]);
    await syncLegacyTaskWorkItem(client, taskId, null, { stage: true });
    await client.query("COMMIT");
    transactionClosed = true;
    return {
      session: agentSessionRowToSession(row),
      alreadyRunning: false,
      releaseToken: {
        taskId,
        sessionId: row.id,
        claimNonce,
        turnId,
        priorTaskStatus: taskRow.status,
        priorHoldReason: taskRow.holdReason,
        priorSessionStatus: null,
        priorProviderState: null,
      },
      expiredCompactionEvent,
    };
  } catch (err: unknown) {
    if (!transactionClosed) {
      await client.query("ROLLBACK").catch(() => {
        /* best-effort rollback */
      });
    }
    if (err instanceof WorkerError) throw err;
    throw new DatabaseError(
      `Failed to claim agent_session turn for task ${taskId}`,
      err instanceof Error ? err : undefined,
    );
  } finally {
    client.release();
  }
}

/**
 * Release a route-side queued claim when pre-enqueue preparation fails.
 *
 * The claim token is a compare-and-set capability for one exact queued
 * generation. The task and session are locked in claim order, and both must
 * still reflect that claim before either status is restored. A worker that has
 * promoted the session to `running`, or a later claim that reused the session,
 * therefore wins without being clobbered by stale error cleanup.
 */
export async function releaseAgentSessionTurnClaim(
  pool: PgPool,
  token: AgentSessionTurnClaimToken,
  options: AgentSessionTurnClaimReleaseOptions = {},
): Promise<{ released: boolean }> {
  const client = await pool.connect();
  let transactionClosed = false;
  try {
    await client.query("BEGIN");
    const task = await client.query<{ id: string; status: string }>(
      `SELECT id, status FROM tasks WHERE id = $1 FOR UPDATE`,
      [token.taskId],
    );
    const session = await client.query<{ task_id: string; status: string; provider_options: unknown }>(
      `SELECT task_id, status, provider_options
         FROM agent_sessions
        WHERE id = $1
        FOR UPDATE`,
      [token.sessionId],
    );
    const taskRow = task.rows[0];
    const sessionRow = session.rows[0];
    const ownsQueuedClaim =
      taskRow?.status === TASK_STATUS_CLAIMED &&
      sessionRow?.task_id === token.taskId &&
      sessionRow.status === "queued" &&
      providerOptionString(sessionRow.provider_options, AGENT_SESSION_TURN_CLAIM_PROVIDER_OPTION) ===
        token.claimNonce &&
      providerOptionString(sessionRow.provider_options, AGENT_SESSION_TURN_CLAIM_MESSAGE_ID_PROVIDER_OPTION) ===
        token.turnId;

    if (!ownsQueuedClaim) {
      await client.query("ROLLBACK");
      transactionClosed = true;
      return { released: false };
    }

    if (options.fromMessageSeq !== undefined && options.fromMessageSeq !== null) {
      await client.query(
        `DELETE FROM skill_bindings
          WHERE scope_type = 'prompt'
            AND scope_id IN (
              SELECT id
                FROM agent_messages
               WHERE session_id = $1 AND seq >= $2
            )`,
        [token.sessionId, options.fromMessageSeq],
      );
      await client.query(`DELETE FROM agent_messages WHERE session_id = $1 AND seq >= $2`, [
        token.sessionId,
        options.fromMessageSeq,
      ]);
    }

    const restoredSessionStatus = token.priorSessionStatus ?? "idle";
    const restoredSession = token.priorProviderState
      ? await client.query(
          `UPDATE agent_sessions
              SET status = $1,
                  provider_session_id = $5,
                  provider_options = $6::jsonb,
                  updated_at = now()
            WHERE id = $2
              AND status = 'queued'
              AND provider_options ->> $3 = $4`,
          [
            restoredSessionStatus,
            token.sessionId,
            AGENT_SESSION_TURN_CLAIM_PROVIDER_OPTION,
            token.claimNonce,
            token.priorProviderState.providerSessionId,
            JSON.stringify(token.priorProviderState.providerOptions),
          ],
        )
      : await client.query(
          `UPDATE agent_sessions
              SET status = $1,
                  provider_options = provider_options - $3 - $4,
                  updated_at = now()
            WHERE id = $2
              AND status = 'queued'
              AND provider_options ->> $3 = $5`,
          [
            restoredSessionStatus,
            token.sessionId,
            AGENT_SESSION_TURN_CLAIM_PROVIDER_OPTION,
            AGENT_SESSION_TURN_CLAIM_MESSAGE_ID_PROVIDER_OPTION,
            token.claimNonce,
          ],
        );
    if (restoredSession.rowCount !== 1) {
      await client.query("ROLLBACK");
      transactionClosed = true;
      return { released: false };
    }
    await client.query(`UPDATE tasks SET status = $1, hold_reason = $3, updated_at = now() WHERE id = $2`, [
      token.priorTaskStatus,
      token.taskId,
      token.priorHoldReason ?? null,
    ]);
    await syncLegacyTaskWorkItem(client, token.taskId, null, { stage: true });
    await client.query("COMMIT");
    transactionClosed = true;
    return { released: true };
  } catch (err: unknown) {
    if (!transactionClosed) {
      await client.query("ROLLBACK").catch(() => {
        /* best-effort rollback */
      });
    }
    if (err instanceof DatabaseError) throw err;
    throw new DatabaseError(
      `Failed to release agent_session turn claim for task ${token.taskId}`,
      err instanceof Error ? err : undefined,
    );
  } finally {
    client.release();
  }
}

export function createAgentSessionStore(pool: PgPool): AgentSessionStore {
  return {
    ...createTerminalSessionStore(pool),
    async getOrCreate({ taskId, provider, cwdPath }) {
      const client = await pool.connect();
      let transactionClosed = false;
      try {
        await client.query("BEGIN");
        const task = await client.query<{ id: string; source: TaskSource }>(
          `SELECT id, source FROM tasks WHERE id = $1 FOR UPDATE`,
          [taskId],
        );
        const taskRow = task.rows[0];
        if (!taskRow) throw new DatabaseError(`Task ${taskId} missing while resolving agent_session`);
        assertAgentTaskSource(taskRow.source, "start an AI agent session");
        const existing = await client.query<AgentSessionRow>(
          `SELECT id, task_id, provider, provider_session_id, provider_options, cwd_path, status, created_at, updated_at, last_message_at, failure_count, turn_count, requested_model,
                  CASE WHEN compact_requested_at IS NULL THEN NULL
                       ELSE ${COMPACTION_REQUEST_ID_SQL}
                  END AS compact_requested_at
             FROM agent_sessions
            WHERE task_id = $1 AND status <> 'archived'
            ORDER BY created_at DESC
            LIMIT 1
            FOR UPDATE`,
          [taskId],
        );
        const active = existing.rows[0];
        if (active?.provider === provider && active.cwd_path === cwdPath) {
          await client.query("COMMIT");
          transactionClosed = true;
          return agentSessionRowToSession(active);
        }
        if (active) {
          await archiveProviderSession(client, active);
        }

        const id = randomUUID();
        const inserted = await client.query<AgentSessionRow>(
          `INSERT INTO agent_sessions (id, task_id, provider, cwd_path)
             VALUES ($1, $2, $3, $4)
           RETURNING id, task_id, provider, provider_session_id, provider_options, cwd_path, status, created_at, updated_at, last_message_at, failure_count, turn_count, requested_model`,
          [id, taskId, provider, cwdPath],
        );
        const row = inserted.rows[0];
        if (!row) throw new DatabaseError(`agent_sessions row missing after upsert for task ${taskId}`);
        await client.query("COMMIT");
        transactionClosed = true;
        return agentSessionRowToSession(row);
      } catch (err: unknown) {
        if (!transactionClosed) await client.query("ROLLBACK").catch(() => undefined);
        if (err instanceof WorkerError) throw err;
        throw new DatabaseError(
          `Failed to getOrCreate agent_session for task ${taskId}`,
          err instanceof Error ? err : undefined,
        );
      } finally {
        client.release();
      }
    },

    async getById(id) {
      try {
        const r = await withDbRetry(() =>
          pool.query<AgentSessionRow>(
            `SELECT id, task_id, provider, provider_session_id, provider_options, cwd_path, status, created_at, updated_at, last_message_at, failure_count, turn_count, codex_usage_cumulative, requested_model, purpose
               FROM agent_sessions WHERE id = $1`,
            [id],
          ),
        );
        return r.rows[0] ? agentSessionRowToSession(r.rows[0]) : null;
      } catch (err: unknown) {
        throw new DatabaseError(`Failed to load agent_session ${id}`, err instanceof Error ? err : undefined);
      }
    },

    async getByTask(taskId) {
      try {
        const r = await withDbRetry(() =>
          pool.query<AgentSessionRow>(
            `SELECT id, task_id, provider, provider_session_id, provider_options, cwd_path, status, created_at, updated_at, last_message_at, failure_count, turn_count, requested_model, purpose
               FROM agent_sessions
              WHERE task_id = $1 AND status <> 'archived'
              ORDER BY created_at DESC
              LIMIT 1`,
            [taskId],
          ),
        );
        return r.rows[0] ? agentSessionRowToSession(r.rows[0]) : null;
      } catch (err: unknown) {
        throw new DatabaseError(
          `Failed to load agent_session for task ${taskId}`,
          err instanceof Error ? err : undefined,
        );
      }
    },

    async recordStop(id) {
      await withDbRetry(() =>
        pool.query(
          `UPDATE agent_sessions
              SET provider_options = COALESCE(provider_options, '{}'::jsonb) || jsonb_build_object(
                    $2::text, COALESCE((provider_options ->> $2)::bigint, 0) + 1,
                    $3::text, (SELECT COALESCE(MAX(seq), 0) FROM agent_messages WHERE session_id = $1)
                  )
            WHERE id = $1`,
          [id, AGENT_SESSION_STOP_GENERATION_PROVIDER_OPTION, AGENT_SESSION_STOP_SEQ_PROVIDER_OPTION],
        ),
      );
    },

    async setStatus(id, status) {
      try {
        // Retry transient connection blips: a terminal setStatus("error")
        // that throws on a pool-timeout used to bubble up, get the job nack'd,
        // and re-enqueue the (paid) turn forever (prod incident 2026-05-27).
        await withDbRetry(() =>
          pool.query(`UPDATE agent_sessions SET status = $1, updated_at = now() WHERE id = $2`, [status, id]),
        );
      } catch (err: unknown) {
        throw new DatabaseError(
          `Failed to set status ${status} on agent_session ${id}`,
          err instanceof Error ? err : undefined,
        );
      }
    },

    async finalizeWithTask(sessionId, taskId, status, opts) {
      return finalizeSessionAndTask(pool, {
        sessionId,
        taskId,
        status,
        onlyIfInFlight: opts?.onlyIfInFlight,
        providerObservation: opts?.providerObservation,
        startFence: opts?.startFence,
        claimFence: opts?.claimFence,
      });
    },

    async finalizeWithTaskAndMessage(sessionId, taskId, status, lifecycle, opts) {
      return finalizeSessionAndTaskWithMessage(pool, {
        sessionId,
        taskId,
        status,
        lifecycle,
        onlyIfInFlight: opts?.onlyIfInFlight,
        providerObservation: opts?.providerObservation,
        expectedStatus: opts?.expectedStatus,
        expectedClaimNonce: opts?.expectedClaimNonce,
      });
    },
    async finalizePushTerminalTransition(sessionId, taskId, outcome, opts) {
      return finalizePushTerminalTransition(pool, {
        sessionId,
        taskId,
        outcome,
        providerObservation: opts?.providerObservation,
        lastMessageAt: opts?.lastMessageAt,
      });
    },

    async updateProviderSessionId(id, providerSessionId, providerModel, providerSessionCore) {
      try {
        await withDbRetry(() => {
          if (providerSessionId === null) {
            return pool.query(
              `UPDATE agent_sessions
                  SET provider_session_id = NULL,
                      provider_options = COALESCE(provider_options, '{}'::jsonb) - $2 - $3,
                      updated_at = now()
                WHERE id = $1`,
              [id, PROVIDER_SESSION_MODEL_OPTION, PROVIDER_SESSION_CORE_OPTION],
            );
          }
          if (providerModel && providerSessionCore) {
            return pool.query(
              `UPDATE agent_sessions
                  SET provider_session_id = $1,
                      provider_options = jsonb_set(
                        jsonb_set(
                          COALESCE(provider_options, '{}'::jsonb),
                          ARRAY[$3],
                          to_jsonb($4::text),
                          true
                        ),
                        ARRAY[$5],
                        to_jsonb($6::text),
                        true
                      ),
                      updated_at = now()
                WHERE id = $2`,
              [
                providerSessionId,
                id,
                PROVIDER_SESSION_MODEL_OPTION,
                providerModel,
                PROVIDER_SESSION_CORE_OPTION,
                providerSessionCore,
              ],
            );
          }
          if (providerSessionCore) {
            return pool.query(
              `UPDATE agent_sessions
                  SET provider_session_id = $1,
                      provider_options = jsonb_set(
                        COALESCE(provider_options, '{}'::jsonb),
                        ARRAY[$3],
                        to_jsonb($4::text),
                        true
                      ),
                      updated_at = now()
                WHERE id = $2`,
              [providerSessionId, id, PROVIDER_SESSION_CORE_OPTION, providerSessionCore],
            );
          }
          if (providerModel) {
            return pool.query(
              `UPDATE agent_sessions
                  SET provider_session_id = $1,
                      provider_options = jsonb_set(
                        COALESCE(provider_options, '{}'::jsonb),
                        ARRAY[$3],
                        to_jsonb($4::text),
                        true
                      ),
                      updated_at = now()
                WHERE id = $2`,
              [providerSessionId, id, PROVIDER_SESSION_MODEL_OPTION, providerModel],
            );
          }
          return pool.query(`UPDATE agent_sessions SET provider_session_id = $1, updated_at = now() WHERE id = $2`, [
            providerSessionId,
            id,
          ]);
        });
      } catch (err: unknown) {
        throw new DatabaseError(
          `Failed to set provider_session_id on agent_session ${id}`,
          err instanceof Error ? err : undefined,
        );
      }
    },

    async updateRuntimeCapabilityPromptDigest(id, digest) {
      try {
        await withDbRetry(() =>
          pool.query(
            `UPDATE agent_sessions
                SET provider_options = jsonb_set(
                      COALESCE(provider_options, '{}'::jsonb),
                      '{${RUNTIME_CAPABILITY_PROMPT_DIGEST_OPTION}}',
                      to_jsonb($1::text),
                      true
                    ),
                    updated_at = now()
              WHERE id = $2`,
            [digest, id],
          ),
        );
      } catch (err: unknown) {
        throw new DatabaseError(
          `Failed to set runtime capability prompt digest on agent_session ${id}`,
          err instanceof Error ? err : undefined,
        );
      }
    },

    async updateCliRunDiagnostics(id, diagnostic) {
      try {
        await withDbRetry(() =>
          pool.query(
            `UPDATE agent_sessions
                SET provider_options = jsonb_set(
                      COALESCE(provider_options, '{}'::jsonb),
                      '{cli_run_diagnostics}',
                      $1::jsonb,
                      true
                    ),
                    updated_at = now()
              WHERE id = $2`,
            [JSON.stringify(diagnostic), id],
          ),
        );
      } catch (err: unknown) {
        throw new DatabaseError(
          `Failed to set cli_run_diagnostics on agent_session ${id}`,
          err instanceof Error ? err : undefined,
        );
      }
    },

    async updateCodexUsageCumulative(id, cumulative) {
      try {
        await withDbRetry(() =>
          pool.query(`UPDATE agent_sessions SET codex_usage_cumulative = $1::jsonb, updated_at = now() WHERE id = $2`, [
            JSON.stringify(cumulative),
            id,
          ]),
        );
      } catch (err: unknown) {
        throw new DatabaseError(
          `Failed to set codex_usage_cumulative on agent_session ${id}`,
          err instanceof Error ? err : undefined,
        );
      }
    },

    async updateLastContextTokens(id, tokens) {
      try {
        await withDbRetry(() =>
          pool.query(
            // `tokens` may be null: that is the explicit "no measurement this
            // turn" state, and it must overwrite a previous value rather than
            // be skipped. The timestamp still advances so the row reflects when
            // the session was last looked at.
            `UPDATE agent_sessions
                SET last_context_tokens = $1::integer, last_context_tokens_at = now(), updated_at = now()
              WHERE id = $2`,
            [tokens, id],
          ),
        );
      } catch (err: unknown) {
        throw new DatabaseError(
          `Failed to set last_context_tokens on agent_session ${id}`,
          err instanceof Error ? err : undefined,
        );
      }
    },

    async appendMessage(envelope) {
      try {
        const authorUserId = userAuthorIdForDeletionFence(envelope);
        // Resolve parent_id to NULL in-statement when the parent isn't present.
        // A child can reference a parent that an earlier transient blip dropped
        // (orphaned) — under concurrency this happens routinely. A missing parent
        // LINK must never block persistence (the FK is ON DELETE SET NULL, so a
        // null link is valid), and we must NOT let the INSERT raise a FK
        // violation: that error both failed the turn AND spammed Postgres logs
        // (~19/2h) before re-firing on every resume (prod incident 2026-05-27).
        // `(SELECT id FROM agent_messages WHERE id = $7)` yields the parent id
        // when it exists and NULL otherwise (and NULL when $7 itself is NULL) —
        // one statement, no FK error, no extra round-trip. The same statement
        // updates session recency only once per debounce window; every message
        // still inserts immediately without a second DB round-trip.
        const result = await withDbRetry(() =>
          pool.query<{ author_eligible: boolean }>(
            `WITH eligible_author AS MATERIALIZED (
               ${accountWriteEligibleUserSql("$11::uuid", "share")}
             ), inserted AS (
               INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, parent_id, subagent_id, created_at)
               SELECT $1, $2, $3, $4, $5, $6::jsonb,
                      (SELECT id FROM agent_messages WHERE id = $7::uuid),
                      $8, $9
                WHERE $11::uuid IS NULL OR EXISTS (SELECT 1 FROM eligible_author)
               ON CONFLICT (session_id, seq) DO NOTHING
               RETURNING session_id, created_at
             ), updated AS (
             UPDATE agent_sessions AS sessions
                SET last_message_at = inserted.created_at,
                    updated_at = now()
               FROM inserted
              WHERE sessions.id = inserted.session_id
                AND (
                  sessions.last_message_at IS NULL
                  OR sessions.last_message_at <=
                     inserted.created_at - ($10::double precision * interval '1 millisecond')
                )
               RETURNING sessions.id
             )
             SELECT $11::uuid IS NULL OR EXISTS (SELECT 1 FROM eligible_author) AS author_eligible`,
            [
              envelope.id,
              envelope.session_id,
              envelope.seq,
              envelope.role,
              envelope.message_type,
              serializeJsonbContent(envelope.content),
              envelope.parent_id,
              envelope.subagent_id,
              envelope.created_at,
              LAST_MESSAGE_AT_DEBOUNCE_MS,
              authorUserId,
            ],
          ),
        );
        if (result.rows[0]?.author_eligible === false) {
          throw new WorkerError("Account deletion is in progress", "ACCOUNT_DELETION_IN_PROGRESS", 403);
        }
      } catch (err: unknown) {
        if (err instanceof WorkerError && !(err instanceof DatabaseError)) throw err;
        throw new DatabaseError(
          `Failed to append agent_message ${envelope.id} for session ${envelope.session_id}`,
          err instanceof Error ? err : undefined,
        );
      }
    },

    async appendMessageIfAbsent(envelope) {
      try {
        const authorUserId = userAuthorIdForDeletionFence(envelope);
        const result = await withDbRetry(() =>
          pool.query<{ inserted: boolean; author_eligible: boolean }>(
            `WITH eligible_author AS MATERIALIZED (
               ${accountWriteEligibleUserSql("$11::uuid", "share")}
             ), inserted AS (
               INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, parent_id, subagent_id, created_at)
               SELECT $1, $2, $3, $4, $5, $6::jsonb,
                      (SELECT id FROM agent_messages WHERE id = $7::uuid),
                      $8, $9
                WHERE $11::uuid IS NULL OR EXISTS (SELECT 1 FROM eligible_author)
               ON CONFLICT DO NOTHING
               RETURNING id, session_id, seq, role, message_type, content, created_at
             ), updated AS (
               UPDATE agent_sessions AS sessions
                  SET last_message_at = inserted.created_at,
                      updated_at = now()
                 FROM inserted
                WHERE sessions.id = inserted.session_id
                  AND (
                    sessions.last_message_at IS NULL
                    OR sessions.last_message_at <=
                       inserted.created_at - ($10::double precision * interval '1 millisecond')
                  )
               RETURNING sessions.id
             )
             SELECT EXISTS (SELECT 1 FROM inserted) AS inserted,
                    $11::uuid IS NULL OR EXISTS (SELECT 1 FROM eligible_author) AS author_eligible`,
            [
              envelope.id,
              envelope.session_id,
              envelope.seq,
              envelope.role,
              envelope.message_type,
              serializeJsonbContent(envelope.content),
              envelope.parent_id,
              envelope.subagent_id,
              envelope.created_at,
              LAST_MESSAGE_AT_DEBOUNCE_MS,
              authorUserId,
            ],
          ),
        );
        const row = result.rows[0];
        if (row?.author_eligible === false) {
          throw new WorkerError("Account deletion is in progress", "ACCOUNT_DELETION_IN_PROGRESS", 403);
        }
        if (row?.inserted === true) return "inserted";
        const verified = await withDbRetry(() =>
          pool.query<{ exact_existing: boolean }>(
            `SELECT EXISTS (
             SELECT 1 FROM agent_messages
              WHERE id = $1 AND session_id = $2 AND seq = $3
                AND role = $4 AND message_type = $5 AND content = $6::jsonb
           ) AS exact_existing`,
            [
              envelope.id,
              envelope.session_id,
              envelope.seq,
              envelope.role,
              envelope.message_type,
              serializeJsonbContent(envelope.content),
            ],
          ),
        );
        return verified.rows[0]?.exact_existing === true ? "exact_existing" : "conflict";
      } catch (err: unknown) {
        if (err instanceof WorkerError && !(err instanceof DatabaseError)) throw err;
        throw new DatabaseError(
          `Failed to append agent_message ${envelope.id} for session ${envelope.session_id}`,
          err instanceof Error ? err : undefined,
        );
      }
    },

    async updateLifecycleTiming(sessionId, messageId, timing) {
      try {
        const result = await pool.query<{ id: string }>(
          `UPDATE agent_messages
                SET content = jsonb_set(content, '{timing}', $3::jsonb, true)
              WHERE session_id = $1
                AND id = $2
                AND message_type = 'lifecycle'
                AND content->>'type' = 'lifecycle'
            RETURNING id`,
          [sessionId, messageId, JSON.stringify(timing)],
        );
        return Boolean(result.rows[0]);
      } catch (err: unknown) {
        throw new DatabaseError(
          `Failed to update lifecycle timing on agent_message ${messageId} for session ${sessionId}`,
          err instanceof Error ? err : undefined,
        );
      }
    },

    async loadMessage(sessionId, messageId) {
      try {
        const r = await pool.query<AgentMessageRow>(
          `SELECT am.id, am.session_id, am.seq, am.role, am.message_type, am.content,
                  am.parent_id, am.subagent_id, am.created_at,
                  u.id::text AS author_id, u.email AS author_email, u.name AS author_name,
                  u.avatar_url AS author_avatar_url
             FROM agent_messages am
             JOIN agent_sessions s ON s.id = am.session_id
             LEFT JOIN tasks t ON t.id = s.task_id
             LEFT JOIN users u ON u.id = t.created_by
            WHERE am.session_id = $1 AND am.id = $2
            LIMIT 1`,
          [sessionId, messageId],
        );
        return r.rows[0] ? rowToEnvelope(r.rows[0]) : null;
      } catch (err: unknown) {
        throw new DatabaseError(
          `Failed to load agent_message ${messageId} for session ${sessionId}`,
          err instanceof Error ? err : undefined,
        );
      }
    },

    async loadMessages(sessionId, afterSeq = 0, limit?: number) {
      try {
        const limitClause = limit === undefined ? "" : "\n            LIMIT $3";
        const r = await pool.query<AgentMessageRow>(
          `SELECT am.id, am.session_id, am.seq, am.role, am.message_type, am.content,
                  am.parent_id, am.subagent_id, am.created_at,
                  u.id::text AS author_id, u.email AS author_email, u.name AS author_name,
                  u.avatar_url AS author_avatar_url
             FROM agent_messages am
             JOIN agent_sessions s ON s.id = am.session_id
             LEFT JOIN tasks t ON t.id = s.task_id
             LEFT JOIN users u ON u.id = t.created_by
            WHERE am.session_id = $1 AND am.seq > $2
            ORDER BY am.seq ASC${limitClause}`,
          limit === undefined ? [sessionId, afterSeq] : [sessionId, afterSeq, limit],
        );
        return r.rows.map(rowToEnvelope);
      } catch (err: unknown) {
        throw new DatabaseError(
          `Failed to load agent_messages for session ${sessionId}`,
          err instanceof Error ? err : undefined,
        );
      }
    },

    async latestSeq(sessionId) {
      try {
        const r = await pool.query<{ max: string | null }>(
          `SELECT MAX(seq)::text AS max FROM agent_messages WHERE session_id = $1`,
          [sessionId],
        );
        const max = r.rows[0]?.max;
        return max ? Number(max) : 0;
      } catch (err: unknown) {
        throw new DatabaseError(
          `Failed to read latestSeq for session ${sessionId}`,
          err instanceof Error ? err : undefined,
        );
      }
    },

    async recordTurnOutcome(id, { failed }) {
      try {
        const r = await withDbRetry(() =>
          pool.query<{ failure_count: number; turn_count: number }>(
            `UPDATE agent_sessions
                SET turn_count = turn_count + 1,
                    failure_count = CASE WHEN $2 THEN failure_count + 1 ELSE 0 END,
                    updated_at = now()
              WHERE id = $1
            RETURNING failure_count, turn_count`,
            [id, failed],
          ),
        );
        const row = r.rows[0];
        return { failureCount: row?.failure_count ?? 0, turnCount: row?.turn_count ?? 0 };
      } catch (err: unknown) {
        throw new DatabaseError(
          `Failed to record turn outcome for agent_session ${id}`,
          err instanceof Error ? err : undefined,
        );
      }
    },
  };
}

export async function resetAgentSessionToMessage(
  pool: PgPool,
  sessionId: string,
  messageId: string,
): Promise<AgentEventEnvelope[]> {
  const client = await pool.connect();
  let committed = false;
  try {
    await client.query("BEGIN");
    const sessionResult = await client.query<{ status: AgentSessionStatus }>(
      `SELECT status FROM agent_sessions WHERE id = $1 FOR UPDATE`,
      [sessionId],
    );
    const session = sessionResult.rows[0];
    if (!session) throw new NotFoundError("Session", sessionId);
    // Reset is only safe from settled statuses. `queued` (claimed), `running`
    // (streaming) and `awaiting_user` (worker blocked inside the question tool)
    // are all in-flight — the same set claimAgentSessionForTurn rejects. If we
    // truncate the transcript under any of them, the live turn keeps running and
    // later clobbers the reset: it writes a terminal status over our `idle` and
    // can append a synthetic error into the just-truncated transcript. Whitelist
    // the safe statuses so any future status is blocked by default.
    if (session.status !== "idle" && session.status !== "interrupted" && session.status !== "error") {
      throw new WorkerError("Stop the agent before resetting the chat", "SESSION_RUNNING", 409);
    }

    // agent_messages.seq is BIGINT — pg returns it as a string. Normalize to a
    // number (mirrors rowToEnvelope / latestSeq) so the value is safe for any
    // future arithmetic, not just as a bound query parameter.
    const targetResult = await client.query<{ seq: string }>(
      `SELECT seq::text AS seq FROM agent_messages WHERE session_id = $1 AND id = $2`,
      [sessionId, messageId],
    );
    const target = targetResult.rows[0];
    if (!target) throw new NotFoundError("Message", messageId);
    const targetSeq = Number(target.seq);

    // Drop questions tied to the truncated tail, plus any still-`pending`
    // question. The `pending` clause covers the createQuestion window where
    // asked_message_id is briefly NULL (so the join alone would miss it) — a
    // reset wipes the conversation tail, so no pending question may survive.
    // Runs before the message DELETE so the subquery still sees the tail rows.
    await client.query(
      `DELETE FROM pending_agent_questions
        WHERE session_id = $1
          AND (status = 'pending'
               OR asked_message_id IN (
                    SELECT id FROM agent_messages WHERE session_id = $1 AND seq > $2
                  ))`,
      [sessionId, targetSeq],
    );
    await client.query(`DELETE FROM agent_messages WHERE session_id = $1 AND seq > $2`, [sessionId, targetSeq]);
    await client.query(
      `UPDATE agent_sessions
          SET provider_session_id = NULL,
              status = 'idle',
              compact_requested_at = NULL,
              last_message_at = (
                SELECT created_at FROM agent_messages WHERE session_id = $1 ORDER BY seq DESC LIMIT 1
              ),
              updated_at = now()
        WHERE id = $1`,
      [sessionId],
    );

    await client.query("COMMIT");
    committed = true;
    const messages = await pool.query<AgentMessageRow>(
      `SELECT am.id, am.session_id, am.seq, am.role, am.message_type, am.content,
              am.parent_id, am.subagent_id, am.created_at,
              u.id::text AS author_id, u.email AS author_email, u.name AS author_name,
              u.avatar_url AS author_avatar_url
         FROM agent_messages am
         JOIN agent_sessions s ON s.id = am.session_id
         LEFT JOIN tasks t ON t.id = s.task_id
         LEFT JOIN users u ON u.id = t.created_by
        WHERE am.session_id = $1
        ORDER BY am.seq ASC`,
      [sessionId],
    );
    return messages.rows.map(rowToEnvelope);
  } catch (err: unknown) {
    if (!committed) await client.query("ROLLBACK").catch(() => undefined);
    if (err instanceof NotFoundError || err instanceof WorkerError) throw err;
    throw new DatabaseError(
      `Failed to reset agent_session ${sessionId} to message ${messageId}`,
      err instanceof Error ? err : undefined,
    );
  } finally {
    client.release();
  }
}
