import { USER_TURN_MESSAGE_TYPES, USER_TURN_MESSAGE_TYPES_SQL } from "@/agent/user-turn-message-types.ts";
import type { PgPool } from "@/db/pool.ts";

/** Attachment status that owns a live runtime for a project (mirrors runtime-server-store). */
const ACTIVE_ATTACHMENT_STATUS = "active";

/**
 * Exact newest-typed-message predicate shared with Studio media admission.
 * Alias contract: the enclosing query must expose the session as `s` and the
 * turn's own `agent_messages` row as `m` (both callers do). The fence is
 * deliberately `message`-only here: a live answer row is appended inside the
 * turn that asked, which keeps running after it, and an answer turn reuses the
 * asking turn's media entitlement — so an `agent_answer` row never fences this
 * predicate (see `agent/user-turn-message-types.ts`). The turn's OWN row is
 * matched with `USER_TURN_MESSAGE_TYPES`, since an answer turn is keyed by its
 * `agent_answer` row.
 */
export const CURRENT_USER_MESSAGE_PREDICATE_SQL = `NOT EXISTS (
  SELECT 1
    FROM agent_messages newer
   WHERE newer.session_id = s.id
     AND newer.role = 'user'
     AND newer.message_type = 'message'
     AND newer.seq > m.seq
)`;

/**
 * Browser-only, stricter fence on top of the shared one: no newer user row of
 * EITHER type that the worker checked out as a turn of its own (it seeded that
 * turn's `sandbox_turn_admissions` row). A session's turns are serialized by
 * the turn lock, so a newer admitted turn proves the token's turn ended — even
 * when its turn-end revoke was lost. A live in-turn answer row (host-SDK lane)
 * has no admission row and never fences the asking turn. Alias contract as
 * above (`s`, `m`); no positional parameter.
 */
const NO_NEWER_ADMITTED_USER_TURN_PREDICATE_SQL = `NOT EXISTS (
  SELECT 1
    FROM agent_messages newer
    JOIN sandbox_turn_admissions newer_turn
      ON newer_turn.session_id = newer.session_id
     AND newer_turn.turn_id = newer.id
   WHERE newer.session_id = s.id
     AND newer.role = 'user'
     AND newer.message_type IN ${USER_TURN_MESSAGE_TYPES_SQL}
     AND newer.seq > m.seq
)`;

/**
 * Resolves both project ids from token-derived identities. No request field is
 * authority: the session owns one project and the server owns one ACTIVE
 * attachment.
 */
export function createProjectScopeResolver(pool: PgPool) {
  return async (input: { sessionId: string; serverId: string }) => {
    const [sessionRes, serverRes] = await Promise.all([
      pool.query<{ project_id: string | null }>(
        `SELECT t.project_id FROM agent_sessions s JOIN tasks t ON t.id = s.task_id WHERE s.id = $1`,
        [input.sessionId],
      ),
      pool.query<{ project_id: string | null }>(
        `SELECT project_id FROM runtime_server_project_attachments
          WHERE runtime_server_id = $1 AND status = $2 LIMIT 1`,
        [input.serverId, ACTIVE_ATTACHMENT_STATUS],
      ),
    ]);
    return {
      sessionProjectId: sessionRes.rows[0]?.project_id ?? null,
      serverProjectId: serverRes.rows[0]?.project_id ?? null,
    };
  };
}

export interface RuntimeBrowseAuthority {
  activeServerId: string | null;
  turnIsCurrent: boolean;
  /** The verified token row is still unrevoked and unexpired in the SAME snapshot as the turn authority. */
  tokenLive: boolean;
}

/**
 * Resolves the server actively attached to the token session's project and
 * proves the token turn is that running session's in-flight turn: its newest
 * typed message, with no newer admitted user turn of either type. The token
 * row's liveness is re-read in the same statement, so a revoke that lands
 * between the broker's verify call and this read (the next turn's start-of-turn
 * sweep) cannot leave a revoked token authorized by a stale verify.
 */
export function createRuntimeBrowseAuthorityResolver(pool: PgPool) {
  return async (input: { sessionId: string; turnId: string; tokenId: string }): Promise<RuntimeBrowseAuthority> => {
    const { rows } = await pool.query<{
      active_server_id: string | null;
      turn_is_current: boolean;
      token_live: boolean;
    }>(
      `SELECT a.runtime_server_id AS active_server_id,
              COALESCE(tok.revoked_at IS NULL AND tok.expires_at > NOW(), FALSE) AS token_live,
              COALESCE(
                s.status = 'running'
                AND m.id IS NOT NULL
                AND ${CURRENT_USER_MESSAGE_PREDICATE_SQL}
                AND ${NO_NEWER_ADMITTED_USER_TURN_PREDICATE_SQL},
                FALSE
              ) AS turn_is_current
         FROM agent_sessions s
         JOIN tasks t ON t.id = s.task_id
    LEFT JOIN runtime_server_project_attachments a
           ON a.project_id = t.project_id
          AND a.status = $3
    LEFT JOIN agent_messages m
           ON m.id = $2::uuid
          AND m.session_id = s.id
          AND m.role = 'user'
          AND m.message_type = ANY($4::text[])
    LEFT JOIN runtime_tokens tok
           ON tok.id = $5::uuid
          AND tok.session_id = s.id
          AND tok.turn_id = $2::uuid
        WHERE s.id = $1::uuid
        LIMIT 1`,
      [input.sessionId, input.turnId, ACTIVE_ATTACHMENT_STATUS, [...USER_TURN_MESSAGE_TYPES], input.tokenId],
    );
    return {
      activeServerId: rows[0]?.active_server_id ?? null,
      turnIsCurrent: rows[0]?.turn_is_current ?? false,
      tokenLive: rows[0]?.token_live ?? false,
    };
  };
}
