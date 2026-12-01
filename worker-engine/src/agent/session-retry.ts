import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import {
  PROVIDER_SESSION_MODEL_OPTION,
  providerSessionModelFromOptions,
  shouldResetClaudeProviderSession,
} from "@/agent/claude-provider-session-policy.ts";
import {
  AGENT_SESSION_FAILURE_LIMIT,
  AGENT_SESSION_TURN_CLAIM_MESSAGE_ID_PROVIDER_OPTION,
  type AgentSession,
  type AgentSessionRow,
  agentSessionRowToSession,
  archiveProviderSession,
  COMPACTION_REQUEST_ID_SQL,
  hasAgentSessionReachedFailureLimit,
  SESSION_REPLACEMENT_REASONS,
} from "@/agent/session.ts";
import {
  AGENT_SESSION_STOP_SEQ_PROVIDER_OPTION,
  AGENT_SESSION_TURN_CLAIM_PROVIDER_OPTION,
} from "@/agent/session-finalize.ts";
import { lockAgentSessionWorkspaceAuthority } from "@/agent/session-workspace-authority.ts";
import { agentSessionStatusToTaskStatus } from "@/agent/task-status-sync.ts";
import type { TaskStatus } from "@/api/task-db.ts";
import { DatabaseError, WorkerError } from "@/shared/index.ts";
import {
  AGENT_SESSION_COMPACTING_STATUS,
  type AgentEventEnvelope,
  type AgentProviderId,
  type AgentSessionStatus,
} from "@/shared/types/events.ts";
import { syncLegacyTaskWorkItem } from "@/tasks/work-item-dual-write.ts";
import { ProjectWorkspaceRolloutAdmissionError } from "@/workspace-rollout/workspace-project-rollout-state.ts";

const TASK_STATUS_CLAIMED = agentSessionStatusToTaskStatus("queued");

interface RetrySessionPriorState {
  id: string;
  status: AgentSessionStatus;
  cwdPath: string;
  requestedModel: string | null;
  providerSessionId: string | null;
  providerOptions: Record<string, unknown>;
  compactRequestedAt: string | null;
}

export interface AgentSessionRetryCompensation {
  taskId: string;
  priorTaskStatus: TaskStatus;
  retrySessionId: string;
  retrySessionWasCreated: boolean;
  retrySessionPriorState: RetrySessionPriorState | null;
  displacedSessionPriorState: RetrySessionPriorState | null;
  archiveExpiryMessageId: string | null;
}

export type AgentSessionRetryClaim =
  | {
      session: AgentSession;
      alreadyRunning: true;
      expiredCompactionEvent: null;
      compensation: null;
    }
  | {
      session: AgentSession;
      alreadyRunning: false;
      expiredCompactionEvent: AgentEventEnvelope | null;
      compensation: AgentSessionRetryCompensation;
    };

interface AgentSessionRetryClaimInput {
  taskId: string;
  sourceSessionId: string;
  provider: AgentProviderId;
  cwdPath: string;
  artifactsRoot?: string;
  requestedModel?: string | null;
  /** The user message that this retry will execute; recorded before enqueue. */
  turnId: string;
}

export class AgentSessionRetryLimitError extends WorkerError {
  constructor() {
    super(
      "This turn has exhausted its retry limit. Send a new message to try again.",
      "AGENT_SESSION_RETRY_LIMIT_REACHED",
      409,
    );
  }
}

function retrySessionPriorState(row: AgentSessionRow): RetrySessionPriorState {
  const session = agentSessionRowToSession(row);
  return {
    id: row.id,
    status: row.status as AgentSessionStatus,
    cwdPath: row.cwd_path,
    requestedModel: row.requested_model ?? null,
    providerSessionId: row.provider_session_id,
    providerOptions: session.provider_options,
    compactRequestedAt: row.compact_requested_at ?? null,
  };
}

/**
 * Claim an explicit retry without ever attaching it to an unrelated newer
 * session. An exhausted source is refused even after archival, so Retry cannot
 * turn each capped attempt into a fresh session epoch. A genuinely new user
 * message uses claimAgentSessionForTurn instead and may start a clean epoch.
 */
export async function claimAgentSessionForRetryOnClient(
  client: PoolClient,
  { taskId, sourceSessionId, provider, cwdPath, artifactsRoot, requestedModel, turnId }: AgentSessionRetryClaimInput,
): Promise<AgentSessionRetryClaim> {
  let transactionClosed = false;
  try {
    await client.query("BEGIN");
    const workspaceAuthority = await lockAgentSessionWorkspaceAuthority(client, {
      taskId,
      requestedCwdPath: cwdPath,
      artifactsRoot,
    });
    const taskRow = { status: workspaceAuthority.task.status as TaskStatus };
    const claimCwdPath = workspaceAuthority.cwdPath;

    const existing = await client.query<AgentSessionRow>(
      `SELECT id, task_id, provider, provider_session_id, provider_options, cwd_path, status, created_at,
              updated_at, last_message_at, failure_count, turn_count, requested_model,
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
    const activeIsInFlight =
      active?.status === "queued" ||
      active?.status === "running" ||
      active?.status === "awaiting_user" ||
      active?.status === AGENT_SESSION_COMPACTING_STATUS;
    if (activeIsInFlight) {
      if (active.cwd_path !== claimCwdPath) {
        throw new ProjectWorkspaceRolloutAdmissionError(
          null,
          "The active agent session has inconsistent workspace authority; retry after an operator repairs it",
        );
      }
      await client.query("ROLLBACK");
      transactionClosed = true;
      return {
        session: agentSessionRowToSession(active),
        alreadyRunning: true,
        expiredCompactionEvent: null,
        compensation: null,
      };
    }

    const source =
      active?.id === sourceSessionId
        ? active
        : (
            await client.query<AgentSessionRow>(
              `SELECT id, task_id, provider, provider_session_id, provider_options, cwd_path, status, created_at,
                      updated_at, last_message_at, failure_count, turn_count, requested_model,
                      CASE WHEN compact_requested_at IS NULL THEN NULL
                           ELSE ${COMPACTION_REQUEST_ID_SQL}
                      END AS compact_requested_at
                 FROM agent_sessions
                WHERE id = $1 AND task_id = $2
                FOR UPDATE`,
              [sourceSessionId, taskId],
            )
          ).rows[0];
    if (!source) {
      throw new DatabaseError(`agent_sessions retry source ${sourceSessionId} missing for task ${taskId}`);
    }
    if (source.failure_count >= AGENT_SESSION_FAILURE_LIMIT) {
      throw new AgentSessionRetryLimitError();
    }

    const activeReachedFailureLimit = active ? hasAgentSessionReachedFailureLimit(active) : false;
    if (
      active?.id === sourceSessionId &&
      active.provider === provider &&
      active.cwd_path === claimCwdPath &&
      !activeReachedFailureLimit
    ) {
      const priorProviderOptions = agentSessionRowToSession(active).provider_options;
      const nextRequestedModel = requestedModel ?? active.requested_model ?? null;
      const resetsProviderSession = shouldResetClaudeProviderSession({
        provider,
        providerSessionModel: providerSessionModelFromOptions(priorProviderOptions) ?? active.requested_model ?? null,
        nextModel: nextRequestedModel,
      });
      // A retry is a new turn, so it takes a new claim like every other claim (`session.ts`). Keeping
      // the stopped turn's nonce would let that turn's worker mistake the retry for itself and
      // settle it as stopped (`agent-worker.ts`, the turn-start fence).
      const claimedProviderOptions: Record<string, unknown> = {
        ...priorProviderOptions,
        [AGENT_SESSION_TURN_CLAIM_PROVIDER_OPTION]: randomUUID(),
        [AGENT_SESSION_TURN_CLAIM_MESSAGE_ID_PROVIDER_OPTION]: turnId,
      };
      if (resetsProviderSession) delete claimedProviderOptions[PROVIDER_SESSION_MODEL_OPTION];
      // Nor may the stopped turn's Stop read as the retry's before its lifecycle lands.
      delete claimedProviderOptions[AGENT_SESSION_STOP_SEQ_PROVIDER_OPTION];
      const claimed = await client.query<AgentSessionRow>(
        `UPDATE agent_sessions
            SET requested_model = $2,
                provider_session_id = CASE WHEN $3::boolean THEN NULL ELSE provider_session_id END,
                provider_options = $4::jsonb,
                status = 'queued',
                updated_at = now()
          WHERE id = $1
        RETURNING id, task_id, provider, provider_session_id, provider_options, cwd_path, status, created_at,
                  updated_at, last_message_at, failure_count, turn_count, requested_model`,
        [active.id, nextRequestedModel, resetsProviderSession, JSON.stringify(claimedProviderOptions)],
      );
      const row = claimed.rows[0];
      if (!row) throw new DatabaseError(`agent_sessions retry source missing after claim for task ${taskId}`);
      await client.query(`UPDATE tasks SET status = $1, updated_at = now() WHERE id = $2 AND status <> $1`, [
        TASK_STATUS_CLAIMED,
        taskId,
      ]);
      await syncLegacyTaskWorkItem(client, taskId, null, { stage: true });
      await client.query("COMMIT");
      transactionClosed = true;
      return {
        session: agentSessionRowToSession(row),
        alreadyRunning: false,
        expiredCompactionEvent: null,
        compensation: {
          taskId,
          priorTaskStatus: taskRow.status,
          retrySessionId: row.id,
          retrySessionWasCreated: false,
          retrySessionPriorState: retrySessionPriorState(active),
          displacedSessionPriorState: null,
          archiveExpiryMessageId: null,
        },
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
      `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status, requested_model, provider_options)
         VALUES ($1, $2, $3, $4, 'queued', $5, jsonb_build_object($6::text, $7::text))
       RETURNING id, task_id, provider, provider_session_id, provider_options, cwd_path, status, created_at,
                 updated_at, last_message_at, failure_count, turn_count, requested_model`,
      [
        id,
        taskId,
        provider,
        claimCwdPath,
        requestedModel ?? null,
        AGENT_SESSION_TURN_CLAIM_MESSAGE_ID_PROVIDER_OPTION,
        turnId,
      ],
    );
    const row = inserted.rows[0];
    if (!row) throw new DatabaseError(`agent_sessions retry insert returned no row for task ${taskId}`);
    await client.query(`UPDATE tasks SET status = $1, updated_at = now() WHERE id = $2 AND status <> $1`, [
      TASK_STATUS_CLAIMED,
      taskId,
    ]);
    await syncLegacyTaskWorkItem(client, taskId, null, { stage: true });
    await client.query("COMMIT");
    transactionClosed = true;
    return {
      session: agentSessionRowToSession(row),
      alreadyRunning: false,
      expiredCompactionEvent,
      compensation: {
        taskId,
        priorTaskStatus: taskRow.status,
        retrySessionId: row.id,
        retrySessionWasCreated: true,
        retrySessionPriorState: null,
        displacedSessionPriorState: active ? retrySessionPriorState(active) : null,
        archiveExpiryMessageId: expiredCompactionEvent?.id ?? null,
      },
    };
  } catch (err: unknown) {
    if (!transactionClosed) {
      await client.query("ROLLBACK").catch(() => {
        /* best-effort rollback */
      });
    }
    if (err instanceof WorkerError) throw err;
    throw new DatabaseError(
      `Failed to claim retry agent_session turn for task ${taskId}`,
      err instanceof Error ? err : undefined,
    );
  }
}

/**
 * Restore the exact retry-claim topology after any failure before enqueue.
 * The caller holds the stable retry advisory lock throughout compensation.
 */
export async function compensateAgentSessionRetryOnClient(
  client: PoolClient,
  compensation: AgentSessionRetryCompensation,
  retryMessageSeq: number | null,
): Promise<void> {
  let transactionClosed = false;
  try {
    await client.query("BEGIN");
    await client.query(`SELECT id FROM tasks WHERE id = $1 FOR UPDATE`, [compensation.taskId]);

    if (retryMessageSeq !== null) {
      await client.query(
        `DELETE FROM skill_bindings
          WHERE scope_type = 'prompt'
            AND scope_id IN (
              SELECT id
                FROM agent_messages
               WHERE session_id = $1 AND seq >= $2
            )`,
        [compensation.retrySessionId, retryMessageSeq],
      );
    }

    if (compensation.retrySessionWasCreated) {
      await client.query(`DELETE FROM agent_sessions WHERE id = $1`, [compensation.retrySessionId]);
    } else if (compensation.retrySessionPriorState) {
      const prior = compensation.retrySessionPriorState;
      if (retryMessageSeq !== null) {
        await client.query(`DELETE FROM agent_messages WHERE session_id = $1 AND seq >= $2`, [
          prior.id,
          retryMessageSeq,
        ]);
      }
      await restoreSession(client, prior);
    }

    if (compensation.displacedSessionPriorState) {
      const displaced = compensation.displacedSessionPriorState;
      if (compensation.archiveExpiryMessageId) {
        await client.query(`DELETE FROM agent_messages WHERE id = $1`, [compensation.archiveExpiryMessageId]);
      }
      await restoreSession(client, displaced);
    }

    await client.query(`UPDATE tasks SET status = $1, updated_at = now() WHERE id = $2`, [
      compensation.priorTaskStatus,
      compensation.taskId,
    ]);
    await syncLegacyTaskWorkItem(client, compensation.taskId, null, { stage: true });
    await client.query("COMMIT");
    transactionClosed = true;
  } catch (error) {
    if (!transactionClosed) {
      await client.query("ROLLBACK").catch(() => {
        /* best-effort rollback */
      });
    }
    throw new DatabaseError(
      `Failed to compensate retry agent_session claim for task ${compensation.taskId}`,
      error instanceof Error ? error : undefined,
    );
  }
}

async function restoreSession(client: PoolClient, prior: RetrySessionPriorState): Promise<void> {
  await client.query(
    `UPDATE agent_sessions
        SET status = $2,
            cwd_path = $3,
            requested_model = $4,
            provider_session_id = $5,
            provider_options = $6::jsonb,
            compact_requested_at = $7::timestamptz,
            updated_at = now()
      WHERE id = $1`,
    [
      prior.id,
      prior.status,
      prior.cwdPath,
      prior.requestedModel,
      prior.providerSessionId,
      JSON.stringify(prior.providerOptions),
      prior.compactRequestedAt,
    ],
  );
}
