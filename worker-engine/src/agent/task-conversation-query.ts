import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { SOMIC_STUDIO_PLAN_TOOL_NAMES } from "@/agent/capabilities/studio-plan-tool.ts";
import {
  TOOL_GROUP_PREVIEW_INPUT_FIELDS,
  TOOL_GROUP_PREVIEW_MAX_BYTES,
} from "@/agent/task-conversation-tool-groups.ts";
import type { PgPool } from "@/db/pool.ts";
import { BROKERED_MCP_MEDIA_USAGE_KEY_PREFIX } from "@/monitoring/mcp-usage-extractor.ts";
import { DatabaseError, isValidUUID, ValidationError } from "@/shared/index.ts";

export const TASK_CONVERSATION_DEFAULT_LIMIT = 200;
export const TASK_CONVERSATION_MAX_LIMIT = 500;
export const TASK_CONVERSATION_INCLUDE_AUTHOR_QUERY_PARAM = "include_author";
/** A reader that understands `tool_calls` on a tool group asks for it; an older reader's strict schema would reject the page. */
export const TASK_CONVERSATION_INCLUDE_TOOL_CALLS_QUERY_PARAM = "include_tool_calls";
/** A reader that understands `result` on an assistant reply asks for it; an older reader's strict schema would reject the page. */
export const TASK_CONVERSATION_INCLUDE_RESULT_QUERY_PARAM = "include_result";
/** A reader that draws the provider-auth card from a turn's error lifecycle asks for its fields; an older reader's strict schema would reject the page. */
export const TASK_CONVERSATION_INCLUDE_PROVIDER_AUTH_FAILURE_QUERY_PARAM = "include_provider_auth_failure";
/**
 * A reader that knows `account_id` on the provider-auth failure asks for it. A
 * separate opt-in: readers that already send `include_provider_auth_failure`
 * parse that object strictly and would reject the page with a new field in it.
 */
export const TASK_CONVERSATION_INCLUDE_PROVIDER_AUTH_ACCOUNT_QUERY_PARAM = "include_provider_auth_account";

const TASK_CONVERSATION_CURSOR_VERSION = 1;
const TASK_CONVERSATION_CURSOR_DOMAIN = "task-conversation-cursor:v1:";
const TASK_CONVERSATION_CURSOR_MAX_LENGTH = 1_024;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const POSITIVE_BIGINT_PATTERN = /^(0|[1-9]\d*)$/;

export interface TaskConversationOrderKey {
  sessionCreatedAt: Date;
  sessionId: string;
  messageSeq: string;
  messageId: string;
}

export interface TaskConversationRow {
  id: string;
  sessionId: string;
  sessionCreatedAt: Date;
  epochIndex: number;
  seq: number;
  role: "user" | "assistant" | "system" | "tool";
  messageType: string;
  content: unknown;
  parentId: string | null;
  subagentId: string | null;
  createdAt: Date;
  pairedToolResultContent: unknown | null;
  /**
   * The Studio-funded ImageGen occurrence the host durably observed for this
   * exact accepted user turn. This excludes provider tool-result claims and
   * accepted-message authorization.
   */
  hostObservedImageGen?: unknown | null;
  /**
   * Raw joined settlement state, public receipt projection, and bridge
   * diagnosis for the turn whose reply THIS row represents, or null. Projected
   * by `toTurnSettlementNotice`; no consumer reads it directly.
   */
  settlement: unknown | null;
  /**
   * The task creator, for a user message persisted before messages carried
   * their own author. The session replay (`rowToEnvelope`) attributes such a
   * message to the same person, so both renderers of one row agree.
   */
  legacyAuthor?: unknown | null;
}

export interface TaskConversationPage {
  rows: TaskConversationRow[];
  hasMore: boolean;
  nextCursor: string | null;
}

interface TaskConversationDbRow {
  id: string;
  session_id: string;
  session_created_at: Date | string;
  epoch_index: number | string;
  seq: number | string;
  role: string;
  message_type: string;
  content: unknown;
  parent_id: string | null;
  subagent_id: string | null;
  created_at: Date | string;
  paired_tool_result_content: unknown | null;
  host_observed_image_gen: unknown | null;
  settlement: unknown | null;
  legacy_author: unknown | null;
}

interface TaskConversationCursorPayload {
  v: number;
  task_id: string;
  session_created_at: string;
  session_id: string;
  message_seq: string;
  message_id: string;
  check: string;
}

export function parseTaskConversationLimit(raw: string | null): number {
  if (raw === null) return TASK_CONVERSATION_DEFAULT_LIMIT;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > TASK_CONVERSATION_MAX_LIMIT) {
    throw new ValidationError(`limit must be an integer between 1 and ${TASK_CONVERSATION_MAX_LIMIT}`, {
      limit: `got "${raw}"`,
    });
  }
  return parsed;
}

function parseTrueFlag(name: string, rawValues: readonly string[]): boolean {
  if (rawValues.length === 0) return false;
  if (rawValues.length !== 1 || rawValues[0] !== "true") {
    throw new ValidationError(`${name} must appear at most once and equal true`, {
      [name]: 'must be exactly "true"',
    });
  }
  return true;
}

export function parseTaskConversationIncludeAuthor(rawValues: readonly string[]): boolean {
  return parseTrueFlag(TASK_CONVERSATION_INCLUDE_AUTHOR_QUERY_PARAM, rawValues);
}

export function parseTaskConversationIncludeToolCalls(rawValues: readonly string[]): boolean {
  return parseTrueFlag(TASK_CONVERSATION_INCLUDE_TOOL_CALLS_QUERY_PARAM, rawValues);
}

export function parseTaskConversationIncludeResult(rawValues: readonly string[]): boolean {
  return parseTrueFlag(TASK_CONVERSATION_INCLUDE_RESULT_QUERY_PARAM, rawValues);
}

export function parseTaskConversationIncludeProviderAuthFailure(rawValues: readonly string[]): boolean {
  return parseTrueFlag(TASK_CONVERSATION_INCLUDE_PROVIDER_AUTH_FAILURE_QUERY_PARAM, rawValues);
}

export function parseTaskConversationIncludeProviderAuthAccount(rawValues: readonly string[]): boolean {
  return parseTrueFlag(TASK_CONVERSATION_INCLUDE_PROVIDER_AUTH_ACCOUNT_QUERY_PARAM, rawValues);
}

export function encodeTaskConversationCursor(taskId: string, key: TaskConversationOrderKey): string {
  const unsigned = {
    v: TASK_CONVERSATION_CURSOR_VERSION,
    task_id: taskId,
    session_created_at: key.sessionCreatedAt.toISOString(),
    session_id: key.sessionId,
    message_seq: key.messageSeq,
    message_id: key.messageId,
  };
  const unsignedJson = JSON.stringify(unsigned);
  const payload: TaskConversationCursorPayload = {
    ...unsigned,
    check: cursorCheck(unsignedJson),
  };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function decodeTaskConversationCursor(raw: string, taskId: string): TaskConversationOrderKey {
  if (
    raw.length === 0 ||
    raw.length > TASK_CONVERSATION_CURSOR_MAX_LENGTH ||
    !BASE64URL_PATTERN.test(raw) ||
    Buffer.from(raw, "base64url").toString("base64url") !== raw
  ) {
    throw invalidCursor("invalid encoding");
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw invalidCursor("invalid encoding");
  }
  if (!isRecord(decoded) || Object.keys(decoded).sort().join(",") !== CURSOR_KEYS) {
    throw invalidCursor("invalid shape");
  }
  const payload = decoded as unknown as TaskConversationCursorPayload;
  if (
    payload.v !== TASK_CONVERSATION_CURSOR_VERSION ||
    typeof payload.task_id !== "string" ||
    typeof payload.session_created_at !== "string" ||
    typeof payload.session_id !== "string" ||
    typeof payload.message_seq !== "string" ||
    typeof payload.message_id !== "string" ||
    typeof payload.check !== "string" ||
    !isValidUUID(payload.task_id) ||
    !isValidUUID(payload.session_id) ||
    !isValidUUID(payload.message_id) ||
    !POSITIVE_BIGINT_PATTERN.test(payload.message_seq)
  ) {
    throw invalidCursor("invalid shape");
  }
  if (payload.task_id !== taskId) throw invalidCursor("cursor must belong to the same task");

  const sessionCreatedAt = new Date(payload.session_created_at);
  if (!Number.isFinite(sessionCreatedAt.getTime()) || sessionCreatedAt.toISOString() !== payload.session_created_at) {
    throw invalidCursor("invalid timestamp");
  }
  const unsignedJson = JSON.stringify({
    v: payload.v,
    task_id: payload.task_id,
    session_created_at: payload.session_created_at,
    session_id: payload.session_id,
    message_seq: payload.message_seq,
    message_id: payload.message_id,
  });
  if (cursorCheck(unsignedJson) !== payload.check) throw invalidCursor("integrity check failed");

  return {
    sessionCreatedAt,
    sessionId: payload.session_id,
    messageSeq: payload.message_seq,
    messageId: payload.message_id,
  };
}

/**
 * The history projection around a candidate-row source: `candidateSource` follows
 * `FROM task_sessions ts` and yields at most `$5` rows as `am`; `slimGuard` prefixes
 * the slimming predicate (`"FALSE AND "` keeps every body whole).
 */
function taskConversationRowsSql(candidateSource: string, slimGuard: string): string {
  return `WITH task_sessions AS (
         SELECT s.id,
                date_trunc('milliseconds', s.created_at) AS created_at,
                ROW_NUMBER() OVER (ORDER BY date_trunc('milliseconds', s.created_at) ASC, s.id ASC)::int AS epoch_index
           FROM agent_sessions s
          WHERE s.task_id = $1
       ),
       candidate_messages AS MATERIALIZED (
         SELECT am.id,
                am.session_id,
                ts.created_at AS session_created_at,
                ts.epoch_index,
                am.seq,
                am.role,
                am.message_type,
                am.content,
                am.parent_id,
                am.subagent_id,
                am.created_at
           FROM task_sessions ts
${candidateSource}       ),
       slimmed AS (
         SELECT c.id,
                c.session_id,
                c.session_created_at,
                c.epoch_index,
                c.seq,
                c.role,
                c.message_type,
                -- History draws tool, thinking and sub-agent rows only as a collapsed
                -- group, so keep just the fields the group reads; full bodies load on
                -- tap. Studio Plan calls stay whole: they render as plan cards.
                CASE
                  WHEN NOT slim.applies THEN c.content
                  WHEN c.message_type = 'tool_use' THEN jsonb_build_object(
                    'toolName', c.content->'toolName',
                    'input', COALESCE((
                      SELECT jsonb_object_agg(field.key, left(field.value #>> '{}', $9))
                        FROM jsonb_each(
                               CASE WHEN jsonb_typeof(c.content->'input') = 'object'
                                    THEN c.content->'input' ELSE '{}'::jsonb END
                             ) field
                       WHERE field.key = ANY($8::text[]) AND jsonb_typeof(field.value) = 'string'
                    ), '{}'::jsonb)
                  )
                  WHEN c.message_type = 'thinking' THEN jsonb_build_object('text', left(c.content->>'text', $9))
                  WHEN c.message_type = 'sub_agent' THEN jsonb_build_object('agentName', left(c.content->>'agentName', $9))
                  ELSE '{}'::jsonb
                END AS content,
                slim.applies AS slim_content,
                c.parent_id,
                c.subagent_id,
                c.created_at
           FROM candidate_messages c
          CROSS JOIN LATERAL (
            SELECT ${slimGuard}jsonb_typeof(c.content) = 'object'
                   AND c.message_type IN ('tool_use', 'tool_result', 'thinking', 'sub_agent', 'tool_summary')
                   AND NOT (c.message_type = 'tool_use' AND COALESCE(c.content->>'toolName' = ANY($7::text[]), FALSE))
                   AS applies
          ) slim
       ),
       newest AS (
         SELECT am.id,
                am.session_id,
                am.session_created_at,
                am.epoch_index,
                am.seq,
                am.role,
                am.message_type,
                am.content,
                am.parent_id,
                am.subagent_id,
                am.created_at,
                paired.content AS paired_tool_result_content,
                host_observed_image_gen.record AS host_observed_image_gen,
                settlement.record AS settlement
           FROM slimmed am
           LEFT JOIN LATERAL (
             SELECT result.content
               FROM agent_messages result
              WHERE NOT am.slim_content
                AND result.parent_id = am.id
                AND result.session_id = am.session_id
                AND result.message_type = 'tool_result'
              ORDER BY result.seq ASC, result.id ASC
              LIMIT 1
           ) paired ON TRUE
           -- A media receipt is evidence only after the host broker settled
           -- an exact mcp_media occurrence signed for THIS accepted message.
           -- The accepted-message media policy remains authorization, not
           -- proof that ImageGen ran or charged.
           LEFT JOIN LATERAL (
             SELECT jsonb_build_object(
                      'model', usage.model,
                      'funding', usage.funding_source
                    ) AS record
               FROM usage_records usage
              WHERE usage.session_id = am.session_id
                AND usage.type = 'image_gen'
                AND usage.funding_source = 'studio'
                AND usage.idempotency_key LIKE ($6 || am.session_id::text || ':' || am.id::text || ':%')
                AND am.role = 'user'
                AND am.message_type = 'message'
              ORDER BY usage.recorded_at DESC, usage.id DESC
              LIMIT 1
           ) host_observed_image_gen ON TRUE
           -- The turn whose durable reply this row IS, joined by the reply id
           -- bound when settlement was marked. Never matched on text, ordering,
           -- or timestamp: two identical submissions are two turns.
           LEFT JOIN LATERAL (
             SELECT jsonb_build_object(
                      'state', s.state,
                      'resume_attempts', s.resume_attempts,
                      'support_id', d.support_id,
                      'phase', d.phase,
                      'reason', d.reason,
                      'secondary_action', d.secondary_action,
                      'secondary_count', d.secondary_count,
                      'public_receipt', s.public_receipt
                    ) AS record
               FROM agent_turn_settlements s
               LEFT JOIN agent_turn_bridge_diagnoses d
                 ON d.session_id = s.session_id
                AND d.turn_id = s.turn_id
              WHERE am.role = 'assistant'
                AND am.message_type = 'message'
                AND s.session_id = am.session_id
                AND s.reply_message_id = am.id
                AND (
                  s.state = 'settlement_failed'
                  OR s.state = 'archived'
                  OR s.resume_attempts > 0
                )
              LIMIT 1
           ) settlement ON TRUE
       )
       SELECT newest.*,
              -- Same fallback as the session replay's loadMessages join.
              CASE
                WHEN newest.role = 'user' AND newest.message_type = 'message' AND NOT (newest.content ? 'author')
                THEN (
                  SELECT jsonb_build_object('id', creator.id::text, 'name', creator.name, 'avatarUrl', creator.avatar_url)
                    FROM tasks t
                    JOIN users creator ON creator.id = t.created_by
                   WHERE t.id = $1
                )
              END AS legacy_author
         FROM newest
        ORDER BY session_created_at ASC, session_id ASC, seq ASC, id ASC`;
}

/**
 * The history page statement. Exported only so a DB test can EXPLAIN it;
 * `loadTaskConversationRows` is its one production caller.
 *
 * It reads one page, not the whole chat: each session yields at most `$5` rows
 * newest-first straight off `agent_messages_session_seq_idx`, and only those
 * candidates get their tool bodies slimmed, so the cost tracks the page size
 * rather than the chat length.
 *
 * The cursor carries the session time through a JS Date, which keeps only
 * milliseconds, while agent_sessions.created_at holds microseconds. Order and
 * compare at the cursor's precision, or every older row of the session the
 * cursor points into sorts after the cursor and falls off every page.
 */
export const TASK_CONVERSATION_ROWS_SQL = taskConversationRowsSql(
  `          -- seq is unique per session (agent_messages_seq_per_session), so the
          -- cursor's (seq, id) bound is just seq. A CASE rather than an OR keeps
          -- it an index bound instead of a filter over the whole session.
          CROSS JOIN LATERAL (
            SELECT CASE WHEN (ts.created_at, ts.id) = ($2::timestamptz, $3::uuid)
                        THEN $4::bigint ELSE 9223372036854775807 END AS before_seq
          ) upper_bound
          -- The page's lowest seq, read from the index alone. With it the page is a
          -- closed seq range, so the row read stays one page even when the planner
          -- underestimates a big session and picks a bitmap scan plus sort.
          CROSS JOIN LATERAL (
            SELECT COALESCE((
              SELECT b.seq
                FROM agent_messages b
               WHERE b.session_id = ts.id AND b.seq < upper_bound.before_seq
               ORDER BY b.seq DESC
              OFFSET $5 - 1
               LIMIT 1
            ), -9223372036854775807) AS from_seq
          ) lower_bound
          CROSS JOIN LATERAL (
            SELECT m.id, m.session_id, m.seq, m.role, m.message_type, m.content, m.parent_id, m.subagent_id, m.created_at
              FROM agent_messages m
             WHERE m.session_id = ts.id
               AND m.seq < upper_bound.before_seq
               AND m.seq >= lower_bound.from_seq
             ORDER BY m.seq DESC
             LIMIT $5
          ) am
          WHERE $2::timestamptz IS NULL OR (ts.created_at, ts.id) <= ($2::timestamptz, $3::uuid)
          ORDER BY ts.created_at DESC, ts.id DESC, am.seq DESC
          LIMIT $5
`,
  "",
);

/**
 * The same projection over an explicit, caller-bounded set of message ids (a mixed
 * people + agent chat timeline picks its agent rows first). Rows keep their full
 * bodies: the timeline renders tool, thinking and sub-agent events from them.
 */
const TASK_CONVERSATION_ROWS_BY_ID_SQL = taskConversationRowsSql(
  `           JOIN agent_messages am ON am.session_id = ts.id
          WHERE am.id = ANY($10::uuid[])
            AND (
              $2::timestamptz IS NULL
              OR (ts.created_at, ts.id, am.seq) < ($2::timestamptz, $3::uuid, $4::bigint)
            )
          ORDER BY ts.created_at DESC, ts.id DESC, am.seq DESC
          LIMIT $5
`,
  "FALSE AND ",
);

/**
 * Parameters of `TASK_CONVERSATION_ROWS_SQL` (and, with `messageIds`, of the by-id
 * statement, which adds them as `$10`); the statement reads `limit + 1` rows.
 */
export function taskConversationRowsParams(input: {
  taskId: string;
  limit: number;
  cursor?: TaskConversationOrderKey;
  messageIds?: readonly string[];
}) {
  return [
    input.taskId,
    input.cursor?.sessionCreatedAt.toISOString() ?? null,
    input.cursor?.sessionId ?? null,
    input.cursor?.messageSeq ?? null,
    input.limit + 1,
    BROKERED_MCP_MEDIA_USAGE_KEY_PREFIX,
    SOMIC_STUDIO_PLAN_TOOL_NAMES,
    TOOL_GROUP_PREVIEW_INPUT_FIELDS,
    TOOL_GROUP_PREVIEW_MAX_BYTES,
    ...(input.messageIds ? [input.messageIds] : []),
  ];
}

/**
 * Private ordered transcript loader shared by the public display projection
 * and provider-context handoff. It returns raw persisted rows only to trusted
 * server code; callers must apply their own explicit projection.
 *
 * The statement always reads at most `limit + 1` rows. It selects newest-first
 * for keyset pagination, then returns the retained page in chronological order.
 */
export async function loadTaskConversationRows(
  pool: PgPool,
  input: {
    taskId: string;
    limit: number;
    cursor?: TaskConversationOrderKey;
    /** Optional bounded ID projection for mixed conversation timelines. */
    messageIds?: readonly string[];
  },
): Promise<TaskConversationPage> {
  if (!isValidUUID(input.taskId)) {
    throw new ValidationError("task_id must be a valid UUID", { task_id: "must be a valid UUID" });
  }
  if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > TASK_CONVERSATION_MAX_LIMIT) {
    throw new ValidationError(`limit must be an integer between 1 and ${TASK_CONVERSATION_MAX_LIMIT}`);
  }

  try {
    const result = await pool.query<TaskConversationDbRow>(
      input.messageIds ? TASK_CONVERSATION_ROWS_BY_ID_SQL : TASK_CONVERSATION_ROWS_SQL,
      taskConversationRowsParams(input),
    );

    const ordered = result.rows.map(mapTaskConversationRow);
    const hasMore = ordered.length > input.limit;
    const rows = hasMore ? ordered.slice(1) : ordered;
    const oldest = rows[0];
    return {
      rows,
      hasMore,
      nextCursor: hasMore && oldest ? encodeTaskConversationCursor(input.taskId, orderKeyFromRow(oldest)) : null,
    };
  } catch (error) {
    if (error instanceof ValidationError) throw error;
    throw new DatabaseError(
      `Failed to load task conversation for task ${input.taskId}`,
      error instanceof Error ? error : undefined,
    );
  }
}

/**
 * The first result seq of each given tool call, for calls whose result lies
 * outside the loaded history rows (on a newer page). Ids come from rows the
 * caller already authorized; the result must share its call's session.
 */
export async function loadTaskConversationToolResultSeqs(
  pool: PgPool,
  toolUseIds: readonly string[],
): Promise<Map<string, number>> {
  if (toolUseIds.length === 0) return new Map();
  try {
    const result = await pool.query<{ parent_id: string; seq: number | string }>(
      `SELECT result.parent_id, MIN(result.seq) AS seq
         FROM agent_messages result
         JOIN agent_messages tool_call ON tool_call.id = result.parent_id AND tool_call.session_id = result.session_id
        WHERE result.parent_id = ANY($1::uuid[])
          AND result.message_type = 'tool_result'
        GROUP BY result.parent_id`,
      [toolUseIds],
    );
    return new Map(result.rows.map((row) => [row.parent_id, Number(row.seq)]));
  } catch (error) {
    throw new DatabaseError(
      "Failed to load task conversation tool results",
      error instanceof Error ? error : undefined,
    );
  }
}

export function orderKeyFromRow(row: TaskConversationRow): TaskConversationOrderKey {
  return {
    sessionCreatedAt: row.sessionCreatedAt,
    sessionId: row.sessionId,
    messageSeq: String(row.seq),
    messageId: row.id,
  };
}

const CURSOR_KEYS = ["check", "message_id", "message_seq", "session_created_at", "session_id", "task_id", "v"]
  .sort()
  .join(",");

function cursorCheck(unsignedJson: string): string {
  return createHash("sha256")
    .update(`${TASK_CONVERSATION_CURSOR_DOMAIN}${unsignedJson}`)
    .digest("base64url")
    .slice(0, 22);
}

function invalidCursor(reason: string): ValidationError {
  return new ValidationError(`cursor must be a valid task conversation cursor: ${reason}`, { cursor: reason });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function mapTaskConversationRow(row: TaskConversationDbRow): TaskConversationRow {
  const seq = Number(row.seq);
  const epochIndex = Number(row.epoch_index);
  if (!Number.isSafeInteger(seq) || seq < 0 || !Number.isSafeInteger(epochIndex) || epochIndex < 1) {
    throw new DatabaseError(`Invalid task conversation ordering values for message ${row.id}`);
  }
  return {
    id: row.id,
    sessionId: row.session_id,
    sessionCreatedAt: asDate(row.session_created_at, "session.created_at", row.id),
    epochIndex,
    seq,
    role: row.role as TaskConversationRow["role"],
    messageType: row.message_type,
    content: parseJsonb(row.content),
    parentId: row.parent_id,
    subagentId: row.subagent_id,
    createdAt: asDate(row.created_at, "message.created_at", row.id),
    pairedToolResultContent: parseJsonb(row.paired_tool_result_content),
    hostObservedImageGen: parseJsonb(row.host_observed_image_gen),
    settlement: parseJsonb(row.settlement),
    legacyAuthor: parseJsonb(row.legacy_author),
  };
}

function parseJsonb(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  return JSON.parse(raw) as unknown;
}

function asDate(raw: Date | string, field: string, messageId: string): Date {
  const value = raw instanceof Date ? raw : new Date(raw);
  if (!Number.isFinite(value.getTime())) {
    throw new DatabaseError(`Invalid ${field} for task conversation message ${messageId}`);
  }
  return value;
}
