// worker-engine/src/queue/legacy-follow-up-drain.ts
//
// Inert drain for server-authored repair continuations.
//
// Studio used to queue its own follow-up turns — a server-written prompt that
// ran a real provider turn nobody in the chat had asked for. Nothing writes one
// any more, but a job queued by a pre-change worker can still be redelivered.
// Executing it would resurrect exactly the hidden domain authority that was
// removed, so the worker closes it out instead: no provider call, no filesystem
// write, no tool, no billing, no visible message.
//
// The queue payload only says "this came from an old worker". It never
// authorizes the state change — that comes from the durable repair row and its
// accepted parent turn, matched here under the same lock order settlement uses.

import type { PgPool } from "@/db/pool.ts";
import {
  SANDBOX_PROVIDER_ADMISSION_MESSAGE_TYPES,
  SANDBOX_SERVER_FOLLOW_UP_ADMISSION_KIND,
  SANDBOX_SERVER_FOLLOW_UP_KINDS,
} from "./sandbox-turn-provider-admission.ts";
import { settleTurnTerminally } from "./terminal-session-settlement.ts";

/** Private, idempotent evidence that this row was closed out rather than run. */
export const LEGACY_DOMAIN_FOLLOW_UP_DRAIN_MARKER = "legacy_domain_follow_up_drain_v1";
export const LEGACY_DOMAIN_FOLLOW_UP_DRAIN_FIELD = "drained_by";

/**
 * Raised when a worker recognizes a legacy repair job but has no database to
 * close it out with. It is deliberately an error: acknowledging the job would
 * discard the only thing that can still settle the durable row.
 */
export const LEGACY_DOMAIN_FOLLOW_UP_DRAIN_UNAVAILABLE =
  "Legacy repair drain is unavailable: this worker has no database connection";

/**
 * The session states a drain may close. A session that has already moved on —
 * archived, errored, interrupted, awaiting the user, compacting — is somebody
 * else's settled outcome and must not be rewritten by an old row.
 */
export const LEGACY_DRAIN_ELIGIBLE_SESSION_STATUSES = ["idle", "queued", "running"] as const;

export type LegacyDomainFollowUpDrainOutcome =
  /** The row matched and this drain closed the session and its task. */
  | "settled"
  /** A previous drain already closed this row. */
  | "already_drained"
  /** Obsolete, mismatched, superseded, or no longer active — acknowledge, change nothing. */
  | "not_drainable";

/**
 * Only a pre-change worker could have queued a server-authored continuation, so
 * either field is enough to route the job to the drain instead of a turn.
 */
export function isLegacyDomainFollowUpTurn(payload: { serverPrompt?: string; serverFollowUp?: unknown }): boolean {
  return payload.serverPrompt !== undefined || payload.serverFollowUp !== undefined;
}

interface DrainRowState {
  seq: number;
  drained: boolean;
}

export async function drainLegacyDomainFollowUp(
  pool: PgPool,
  input: { sessionId: string; taskId: string; turnId: string },
): Promise<LegacyDomainFollowUpDrainOutcome> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Task before session: the same order every settlement takes, so a drain
    // racing a live turn waits instead of deadlocking with it.
    const task = await client.query(`SELECT 1 FROM tasks WHERE id = $1 FOR UPDATE`, [input.taskId]);
    if (task.rowCount !== 1) return await acknowledge(client);

    const session = await client.query<{ status: string }>(
      `SELECT status FROM agent_sessions WHERE id = $1 AND task_id = $2 FOR UPDATE`,
      [input.sessionId, input.taskId],
    );
    const status = session.rows[0]?.status;
    if (!status || !LEGACY_DRAIN_ELIGIBLE_SESSION_STATUSES.some((eligible) => eligible === status)) {
      return await acknowledge(client);
    }

    const row = await client.query<DrainRowState>(
      `SELECT m.seq,
              m.content->>$6::text = $7::text AS drained
         FROM agent_messages m
        WHERE m.id = $1
          AND m.session_id = $2
          AND m.role = 'system'
          AND m.message_type = 'message'
          AND m.content->>'internal_kind' = $3::text
          AND m.content->>'follow_up_kind' = ANY($4::text[])
          AND m.content->>'parent_turn_id' = m.parent_id::text
          AND EXISTS (
            SELECT 1
              FROM agent_messages parent
             WHERE parent.id = m.parent_id
               AND parent.session_id = m.session_id
               AND parent.role = 'user'
               AND parent.message_type = ANY($5::text[])
          )
        FOR UPDATE`,
      [
        input.turnId,
        input.sessionId,
        SANDBOX_SERVER_FOLLOW_UP_ADMISSION_KIND,
        SANDBOX_SERVER_FOLLOW_UP_KINDS,
        SANDBOX_PROVIDER_ADMISSION_MESSAGE_TYPES,
        LEGACY_DOMAIN_FOLLOW_UP_DRAIN_FIELD,
        LEGACY_DOMAIN_FOLLOW_UP_DRAIN_MARKER,
      ],
    );
    const drainRow = row.rows[0];
    if (!drainRow) return await acknowledge(client);
    if (drainRow.drained) {
      await client.query("COMMIT");
      return "already_drained";
    }

    // A user who has since spoken owns this session's outcome. Closing it from
    // an old repair row would settle a turn that is still someone's live work.
    const newer = await client.query(
      `SELECT 1
         FROM agent_messages
        WHERE session_id = $1
          AND role = 'user'
          AND message_type = ANY($2::text[])
          AND seq > $3
        LIMIT 1`,
      [input.sessionId, SANDBOX_PROVIDER_ADMISSION_MESSAGE_TYPES, drainRow.seq],
    );
    if ((newer.rowCount ?? 0) > 0) return await acknowledge(client);

    await settleTurnTerminally(
      { owner: "legacy_drain", client },
      {
        kind: "legacy_drain",
        ...input,
        markerField: LEGACY_DOMAIN_FOLLOW_UP_DRAIN_FIELD,
        markerValue: LEGACY_DOMAIN_FOLLOW_UP_DRAIN_MARKER,
      },
    );
    await client.query("COMMIT");
    return "settled";
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function acknowledge(client: {
  query: (sql: string) => Promise<unknown>;
}): Promise<LegacyDomainFollowUpDrainOutcome> {
  await client.query("COMMIT");
  return "not_drainable";
}
