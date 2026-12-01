import type { PgPool } from "@/db/pool.ts";
import { projectChatDeliveryInputSql } from "@/projects/project-chat-delivery-input.ts";

export interface AgentTaskSessionVersion {
  ordinal: number;
  seq: number;
  html_path: string | null;
}

export interface AgentTaskSessionLatestUsage {
  model: string | null;
  input_tokens: number;
  output_tokens: number | null;
  reasoning_tokens: number | null;
  cache_read_input_tokens: number | null;
}

export interface AgentTaskSessionLatestCompaction {
  seq: number;
  compacted_through_seq: number;
  trigger: "manual" | "auto" | "deferred";
  request_id: string | null;
  summary: string;
  metrics: Record<string, unknown> | null;
  created_at: string;
}

export interface AgentTaskSessionContextWindow {
  latest_usage: AgentTaskSessionLatestUsage | null;
  latest_compaction: AgentTaskSessionLatestCompaction | null;
  /**
   * The context size the provider measured for the root agent's latest request
   * (input + cache read + cache write of one request), when it was recorded
   * after `latest_compaction`; null otherwise. `latest_usage` is a turn's usage,
   * not a context size.
   */
  observed_context_tokens: number | null;
}

/** One user boundary plus the newest live HTML write before the next boundary. */
export const SESSION_VERSIONS_SQL = `WITH user_messages AS (
       SELECT seq,
              LEAD(seq) OVER (ORDER BY seq) AS next_seq,
              ROW_NUMBER() OVER (ORDER BY seq)::int AS ordinal
         FROM agent_messages
        WHERE session_id = $1
          AND message_type = 'message'
          AND role = 'user'
     )
     SELECT users.ordinal, users.seq, artifact.html_path
       FROM user_messages users
       LEFT JOIN LATERAL (
         SELECT writes.content->>'path' AS html_path
           FROM agent_messages writes
          WHERE writes.session_id = $1
            AND writes.message_type = 'file_write'
            AND writes.seq >= users.seq
            -- Both bounds in the index condition, so each range scans only its own rows.
            AND writes.seq < COALESCE(users.next_seq, 9223372036854775807)
            AND LOWER(writes.content->>'path') LIKE '%.html'
            AND COALESCE(writes.content->>'deletedAt', '') = ''
          ORDER BY writes.seq DESC
          LIMIT 1
       ) artifact ON TRUE
      ORDER BY users.ordinal`;

export async function listSessionVersions(pool: PgPool, sessionId: string): Promise<AgentTaskSessionVersion[]> {
  const result = await pool.query<AgentTaskSessionVersion>(SESSION_VERSIONS_SQL, [sessionId]);
  return result.rows.map((row) => ({ ordinal: Number(row.ordinal), seq: Number(row.seq), html_path: row.html_path }));
}

export interface AgentTaskSessionRunCounts {
  tool_count: number;
  message_count: number;
  file_count: number;
  thinking_count: number;
  /** Newest seq these counts saw; the client adds only live rows after it. */
  through_seq: number;
  /** Start of the latest run: the newest `running` lifecycle row, else the oldest row. */
  started_at: string | null;
  /** The newest terminal lifecycle row at or after `started_at`; null while the run is open. */
  ended_at: string | null;
}

/**
 * The run-stats line over the whole session in one scan, mirroring the client:
 * counts follow `countEnvelopes` in ui/src/lib/agent-run-stats.ts (tool uses,
 * messages except a project-chat delivery's turn input, file writes not
 * deleted, thinking rows) and the times follow `buildAgentSessionTimeline` in
 * ui/src/lib/agent-session-timeline.ts (latest run only). Filters read the
 * `message_type` column, so only user messages, file writes and lifecycle rows
 * detoast their content.
 */
export const SESSION_RUN_COUNTS_SQL = `SELECT counts.tool_count,
            counts.message_count,
            counts.file_count,
            counts.thinking_count,
            counts.through_seq,
            COALESCE(counts.newest_running_at, counts.first_at) AS started_at,
            CASE WHEN counts.newest_terminal_at >= COALESCE(counts.newest_running_at, counts.first_at)
                 THEN counts.newest_terminal_at END AS ended_at
       FROM (
         SELECT COUNT(*) FILTER (WHERE m.message_type = 'tool_use')::int AS tool_count,
                COUNT(*) FILTER (
                  WHERE m.message_type = 'message' AND NOT ${projectChatDeliveryInputSql("m")}
                )::int AS message_count,
                COUNT(*) FILTER (
                  WHERE m.message_type = 'file_write'
                    AND COALESCE(jsonb_typeof(m.content->'deletedAt'), 'null') = 'null'
                )::int AS file_count,
                COUNT(*) FILTER (WHERE m.message_type = 'thinking')::int AS thinking_count,
                COALESCE(MAX(m.seq), 0) AS through_seq,
                MIN(m.created_at) AS first_at,
                MAX(m.created_at) FILTER (
                  WHERE m.message_type = 'lifecycle' AND m.content->>'status' = 'running'
                ) AS newest_running_at,
                MAX(m.created_at) FILTER (
                  WHERE m.message_type = 'lifecycle'
                    AND m.content->>'status' IN ('idle', 'interrupted', 'error', 'archived')
                ) AS newest_terminal_at
           FROM agent_messages m
          WHERE m.session_id = $1
       ) counts`;

interface RunCountsRow {
  tool_count: number | string;
  message_count: number | string;
  file_count: number | string;
  thinking_count: number | string;
  through_seq: number | string;
  started_at: Date | string | null;
  ended_at: Date | string | null;
}

export async function sessionRunCounts(pool: PgPool, sessionId: string): Promise<AgentTaskSessionRunCounts> {
  const result = await pool.query<RunCountsRow>(SESSION_RUN_COUNTS_SQL, [sessionId]);
  const row = result.rows[0];
  return {
    tool_count: Number(row?.tool_count ?? 0),
    message_count: Number(row?.message_count ?? 0),
    file_count: Number(row?.file_count ?? 0),
    thinking_count: Number(row?.thinking_count ?? 0),
    through_seq: Number(row?.through_seq ?? 0),
    started_at: isoOrNull(row?.started_at),
    ended_at: isoOrNull(row?.ended_at),
  };
}

function isoOrNull(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

const RECENT_CONTEXT_ROWS = 200;

const RECENT_USAGE_SQL = `SELECT recent.content
       FROM (
         SELECT seq, message_type, content
           FROM agent_messages
          WHERE session_id = $1
          ORDER BY seq DESC
          LIMIT ${RECENT_CONTEXT_ROWS}
       ) recent
      WHERE recent.message_type = 'lifecycle'
        AND jsonb_typeof(recent.content->'usage'->'inputTokens') = 'number'
      ORDER BY recent.seq DESC
      LIMIT 1`;

export const SESSION_USAGE_FALLBACK_SQL = `SELECT content
       FROM agent_messages
      WHERE session_id = $1
        AND message_type = 'lifecycle'
        AND jsonb_typeof(content->'usage'->'inputTokens') = 'number'
      ORDER BY seq DESC
      LIMIT 1`;

export const SESSION_COMPACTION_SQL = `SELECT seq, content, created_at
       FROM agent_messages
      WHERE session_id = $1
        AND message_type = 'compact_boundary'
      ORDER BY seq DESC
      LIMIT 1`;

interface ContentRow {
  content: unknown;
}

/** Latest measured lifecycle usage, using a cheap transcript tail before exact fallback. */
export async function latestSessionUsage(pool: PgPool, sessionId: string): Promise<AgentTaskSessionLatestUsage | null> {
  const recent = await pool.query<ContentRow>(RECENT_USAGE_SQL, [sessionId]);
  const recentUsage = usageFromContent(recent.rows[0]?.content);
  if (recentUsage) return recentUsage;

  const result = await pool.query<ContentRow>(SESSION_USAGE_FALLBACK_SQL, [sessionId]);
  return usageFromContent(result.rows[0]?.content);
}

interface CompactionRow {
  seq: string | number;
  content: unknown;
  created_at: Date | string;
}

/** Latest committed compaction receipt; only compact-boundary JSON is read. */
export async function latestSessionCompaction(
  pool: PgPool,
  sessionId: string,
): Promise<AgentTaskSessionLatestCompaction | null> {
  const result = await pool.query<CompactionRow>(SESSION_COMPACTION_SQL, [sessionId]);
  const row = result.rows[0];
  if (!row) return null;
  const content = jsonObject(row.content);
  if (!content) return null;
  const trigger = content.trigger;
  if (trigger !== "manual" && trigger !== "auto" && trigger !== "deferred") return null;
  const compactedThroughSeq = content.compactedThroughSeq;
  const summary = content.summary;
  if (typeof compactedThroughSeq !== "number" || typeof summary !== "string") return null;
  const metrics = compactionMetrics(content.metrics);
  const createdAt = row.created_at instanceof Date ? row.created_at : new Date(row.created_at);
  return {
    seq: Number(row.seq),
    compacted_through_seq: compactedThroughSeq,
    trigger,
    request_id: trigger === "deferred" && typeof content.requestId === "string" ? content.requestId : null,
    summary,
    metrics,
    created_at: createdAt.toISOString(),
  };
}

function usageFromContent(raw: unknown): AgentTaskSessionLatestUsage | null {
  const usage = jsonObject(jsonObject(raw)?.usage);
  if (!usage || typeof usage.inputTokens !== "number" || !Number.isFinite(usage.inputTokens)) return null;
  return {
    model: typeof usage.model === "string" ? usage.model : null,
    input_tokens: tokenCount(usage.inputTokens) ?? 0,
    output_tokens: tokenCount(usage.outputTokens),
    reasoning_tokens: tokenCount(usage.reasoningTokens),
    cache_read_input_tokens: tokenCount(usage.cacheReadInputTokens),
  };
}

function tokenCount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value)) : null;
}

function compactionMetrics(value: unknown): Record<string, unknown> | null {
  const metrics = jsonObject(value);
  if (!metrics) return null;
  const wire: Record<string, unknown> = {};
  if (typeof metrics.triggerTokens === "number") wire.trigger_tokens = metrics.triggerTokens;
  if (metrics.triggerSource === "observed" || metrics.triggerSource === "transcript_estimate") {
    wire.trigger_source = metrics.triggerSource;
  }
  if (typeof metrics.thresholdTokens === "number") wire.threshold_tokens = metrics.thresholdTokens;
  if (typeof metrics.contextWindowTokens === "number") wire.context_window_tokens = metrics.contextWindowTokens;
  if (typeof metrics.model === "string") wire.model = metrics.model;
  return Object.keys(wire).length > 0 ? wire : null;
}

function jsonObject(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    try {
      return jsonObject(JSON.parse(value));
    } catch {
      return null;
    }
  }
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
