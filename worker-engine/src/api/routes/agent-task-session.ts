/**
 * `GET /agent/tasks/:taskId/session`: the chat's current agent session as the
 * composer and transcript read it on open: status, agent, model, the effort a
 * chat an agent created starts on, skills used, spend, a pending compaction, and
 * whether the live turn already took a Stop and is only saving its work.
 */

import { observedSessionContextTokens } from "@/agent/compaction/auto-compact-trigger.ts";
import { getDeferredCompactionRequest } from "@/agent/compaction/compaction-store.ts";
import { STUDIO_EFFORTS, type StudioEffort } from "@/agent/model-capabilities/types.ts";
import type { AgentSession, AgentSessionStore } from "@/agent/session.ts";
import { AGENT_TURN_START_STATUSES, isStopAcceptedForLiveTurn, stopSeqFromOptions } from "@/agent/session-finalize.ts";
import { AGENT_MODELS_BY_PROVIDER } from "@/agent/turn-start.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { requireTaskViewer } from "@/api/middleware/require-owner.ts";
import {
  type AgentTaskSessionContextWindow,
  type AgentTaskSessionRunCounts,
  type AgentTaskSessionVersion,
  latestSessionCompaction,
  latestSessionUsage,
  listSessionVersions,
  sessionRunCounts,
} from "@/api/routes/agent-task-session-versions.ts";
import { jsonResponse } from "@/api/utils.ts";
import type { BillingService } from "@/billing/billing-service.ts";
import type { PgPool } from "@/db/pool.ts";
import { isValidUUID, NotFoundError, ValidationError } from "@/shared/index.ts";
import type { AgentProviderId, AgentSessionStatus } from "@/shared/types/events.ts";

export interface AgentTaskSessionResponse {
  session_id: string | null;
  status: AgentSessionStatus | null;
  provider: AgentProviderId | null;
  model: string | null;
  /** The effort a chat an agent created starts on; null everywhere else. */
  requested_effort: StudioEffort | null;
  session_skills: AgentTaskSessionSkill[];
  session_spend_usd: number | null;
  session_sandbox_compute_spend_usd: number | null;
  compact_requested_at: string | null;
  /**
   * The live turn took a Stop and is saving its files; the session reads `interrupted`
   * once that finishes. A reload in between shows the chat paused, not working.
   */
  stop_requested: boolean;
  version_count: number;
  versions: AgentTaskSessionVersion[];
  context_window: AgentTaskSessionContextWindow | null;
  /** Whole-session run-stats counts; null for a session-less task. */
  run_counts: AgentTaskSessionRunCounts | null;
}

interface AgentTaskSessionSkill {
  id: string;
  slug: string;
  name: string;
}

export function createAgentTaskSessionHandler(pool: PgPool, store: AgentSessionStore, billingService?: BillingService) {
  return async function handleAgentTaskSession(req: Request, ctx: AuthContext): Promise<Response> {
    const url = new URL(req.url);
    const taskId = parseTaskSessionPath(url.pathname);
    if (!taskId) {
      throw new ValidationError("taskId must be a valid UUID", { taskId: "must be a valid UUID" });
    }
    const requestedSessionId = url.searchParams.get("session_id");
    if (requestedSessionId !== null && !isValidUUID(requestedSessionId)) {
      throw new ValidationError("session_id must be a valid UUID", { session_id: "must be a valid UUID" });
    }

    await requireTaskViewer(pool, taskId, ctx);
    const session = requestedSessionId ? await store.getById(requestedSessionId) : await store.getByTask(taskId);
    if (requestedSessionId && (!session || session.task_id !== taskId)) {
      throw new NotFoundError("Session", requestedSessionId);
    }
    const [
      persistedModel,
      requestedEffort,
      sessionSkills,
      sessionSpendUsd,
      sessionSandboxComputeSpendUsd,
      compactRequestedAt,
      stopRequested,
      versions,
      latestUsage,
      latestCompaction,
      observedContextTokens,
      runCounts,
    ] = session
      ? await Promise.all([
          latestSessionModel(pool, session.id, session.provider),
          requestedEffortFor(pool, session.id),
          listSessionSkills(pool, session.id),
          getSessionSpendUsd(pool, session.id, billingService),
          getSessionSandboxComputeSpendUsd(pool, session.id, billingService),
          getDeferredCompactionRequest(pool, session.id).then((request) => request?.requestId ?? null),
          isStopRequested(pool, session),
          listSessionVersions(pool, session.id),
          latestSessionUsage(pool, session.id),
          latestSessionCompaction(pool, session.id),
          observedSessionContextTokens(pool, session.id),
          sessionRunCounts(pool, session.id),
        ])
      : [null, null, [], null, null, null, false, [], null, null, null, null];
    const model = persistedModel ?? requestedModelFor(session);
    return jsonResponse({
      session_id: session?.id ?? null,
      status: session?.status ?? null,
      provider: session?.provider ?? null,
      model,
      requested_effort: requestedEffort,
      session_skills: sessionSkills,
      session_spend_usd: sessionSpendUsd,
      session_sandbox_compute_spend_usd: sessionSandboxComputeSpendUsd,
      compact_requested_at: compactRequestedAt,
      stop_requested: stopRequested,
      version_count: versions.length,
      versions,
      context_window: session
        ? {
            latest_usage: latestUsage,
            latest_compaction: latestCompaction,
            observed_context_tokens: observedContextTokens,
          }
        : null,
      run_counts: runCounts,
    } satisfies AgentTaskSessionResponse);
  };
}

/**
 * This chat's cost keeps sub-cent precision: a chat whose only spend is a few
 * connected-app calls ($0.0006 each) still shows its cost. The UI rounds for display.
 */
const SESSION_SPEND_DECIMALS = 6;

/**
 * What the chat cost the team — model tokens, media, compute and connected-app
 * calls (`connector_usage`) — at credit price. Turns run on the person's own
 * subscription (`funding_source = 'personal_subscription'`) cost the team
 * nothing, so they count as zero here, as on Usage and in the monthly total.
 */
async function getSessionSpendUsd(
  pool: PgPool,
  sessionId: string,
  billingService?: BillingService,
): Promise<number | null> {
  const result = await pool.query<{ record_count: number | string; raw_spend_usd: number | string }>(
    `SELECT COUNT(*)::int AS record_count,
            COALESCE(SUM(studio_billable_cost_usd), 0)::double precision AS raw_spend_usd
       FROM usage_records
      WHERE session_id = $1`,
    [sessionId],
  );
  const row = result.rows[0];
  if (!row || Number(row.record_count) === 0) return null;
  const rawSpendUsd = Number(row.raw_spend_usd);
  if (!Number.isFinite(rawSpendUsd) || rawSpendUsd <= 0) return null;
  const scale = 10 ** SESSION_SPEND_DECIMALS;
  const billedSpendUsd = billingService
    ? billingService.toCreditSpendUsd(rawSpendUsd, SESSION_SPEND_DECIMALS)
    : Math.round(rawSpendUsd * scale) / scale;
  return billedSpendUsd > 0 ? billedSpendUsd : null;
}

async function getSessionSandboxComputeSpendUsd(
  pool: PgPool,
  sessionId: string,
  billingService?: BillingService,
): Promise<number | null> {
  const result = await pool.query<{ record_count: number | string; raw_spend_usd: number | string }>(
    `SELECT COUNT(*)::int AS record_count,
            COALESCE(SUM(cost_usd), 0)::double precision AS raw_spend_usd
       FROM usage_records
      WHERE session_id = $1
        AND type = 'sandbox_compute'`,
    [sessionId],
  );
  const row = result.rows[0];
  if (!row || Number(row.record_count) === 0) return null;
  const rawSpendUsd = Number(row.raw_spend_usd);
  if (!Number.isFinite(rawSpendUsd) || rawSpendUsd <= 0) return null;
  const spendUsd = billingService ? billingService.toCreditSpendUsd(rawSpendUsd) : Math.round(rawSpendUsd * 100) / 100;
  return spendUsd > 0 ? spendUsd : null;
}

async function listSessionSkills(pool: PgPool, sessionId: string): Promise<AgentTaskSessionSkill[]> {
  const result = await pool.query<AgentTaskSessionSkill>(
    `SELECT s.id::text AS id, s.slug, s.name
       FROM skill_usage_events sue
       JOIN skills s ON s.id = sue.skill_id
      WHERE sue.session_id = $1
      GROUP BY s.id, s.slug, s.name
      ORDER BY MIN(sue.created_at) ASC, s.slug ASC, s.id ASC`,
    [sessionId],
  );
  return result.rows;
}

/** The recent transcript window covers the common model lookup without scanning long chats. */
const RECENT_SESSION_MODEL_ROWS = 200;

/**
 * Only `message` and `sub_agent` payloads carry a top-level `model`; filtering on the
 * column first keeps tool output in the window from being detoasted.
 */
export const RECENT_MODEL_SQL = `SELECT recent.content->>'model' AS model
       FROM (
         SELECT seq, message_type, content
           FROM agent_messages
          WHERE session_id = $1
            -- The window's lowest seq, read from the index alone, keeps the row read
            -- to the window even when the planner expects a small session and picks
            -- a bitmap scan plus sort over the whole session.
            AND seq >= COALESCE((
              SELECT bound.seq
                FROM agent_messages bound
               WHERE bound.session_id = $1
               ORDER BY bound.seq DESC
              OFFSET ${RECENT_SESSION_MODEL_ROWS - 1}
               LIMIT 1
            ), -9223372036854775807)
          ORDER BY seq DESC
          LIMIT ${RECENT_SESSION_MODEL_ROWS}
       ) recent
      WHERE recent.message_type IN ('message', 'sub_agent')
        AND recent.content ? 'model'
        AND recent.content->>'model' = ANY($2::text[])
      ORDER BY recent.seq DESC
      LIMIT 1`;

async function latestSessionModel(pool: PgPool, sessionId: string, provider: AgentProviderId): Promise<string | null> {
  const models = AGENT_MODELS_BY_PROVIDER[provider];
  const recent = await pool.query<{ model: string }>(RECENT_MODEL_SQL, [sessionId, [...models]]);
  const recentModel = recent.rows[0]?.model;
  if (recentModel) return recentModel;

  const result = await pool.query<{ model: string }>(
    `SELECT content->>'model' AS model
       FROM agent_messages
      WHERE session_id = $1
        AND message_type IN ('message', 'sub_agent')
        AND content ? 'model'
        AND content->>'model' = ANY($2::text[])
      ORDER BY seq DESC
      LIMIT 1`,
    [sessionId, [...models]],
  );
  return result.rows[0]?.model ?? null;
}

export const REQUESTED_EFFORT_SQL = `SELECT first_rows.content->>'requestedEffort' AS effort
       FROM (
         SELECT seq, role, content
           FROM agent_messages
          WHERE session_id = $1
            -- The third row's seq, read from the index alone, closes the range (see
            -- RECENT_MODEL_SQL): the row read stays three rows under any estimate.
            AND seq <= COALESCE((
              SELECT bound.seq
                FROM agent_messages bound
               WHERE bound.session_id = $1
               ORDER BY bound.seq ASC
              OFFSET 2
               LIMIT 1
            ), 9223372036854775807)
          ORDER BY seq ASC
          LIMIT 3
       ) first_rows
      WHERE first_rows.role = 'assistant'
        AND first_rows.content ? 'agentPost'
        AND first_rows.content ? 'requestedEffort'
      ORDER BY first_rows.seq DESC
      LIMIT 1`;

/** The effort an agent chose for a chat it created, from that chat's first note. */
async function requestedEffortFor(pool: PgPool, sessionId: string): Promise<StudioEffort | null> {
  const result = await pool.query<{ effort: string }>(REQUESTED_EFFORT_SQL, [sessionId]);
  const effort = result.rows[0]?.effort;
  return (STUDIO_EFFORTS as readonly string[]).includes(effort ?? "") ? (effort as StudioEffort) : null;
}

/** Whether the live turn already took a Stop; reads the messages only when a press could still apply. */
async function isStopRequested(pool: PgPool, session: AgentSession): Promise<boolean> {
  const stopSeq = stopSeqFromOptions(session.provider_options);
  const statuses: readonly AgentSessionStatus[] = AGENT_TURN_START_STATUSES;
  if (stopSeq === null || !statuses.includes(session.status)) return false;
  // `seq` is BIGINT, which the driver returns as text. Order by the column, not the text alias
  // of the same name: as text "9" sorts after "10".
  const result = await pool.query<{ seq: string }>(
    `SELECT seq::text AS seq
       FROM agent_messages
      WHERE session_id = $1 AND message_type = 'lifecycle' AND content->>'status' = ANY($2::text[])
      ORDER BY agent_messages.seq DESC
      LIMIT 1`,
    [session.id, [...AGENT_TURN_START_STATUSES]],
  );
  return isStopAcceptedForLiveTurn({
    status: session.status,
    stopSeq,
    latestTurnStartSeq: result.rows[0] ? Number(result.rows[0].seq) : null,
  });
}

function requestedModelFor(session: AgentSession | null): string | null {
  if (!session?.requested_model) return null;
  return AGENT_MODELS_BY_PROVIDER[session.provider].includes(session.requested_model) ? session.requested_model : null;
}

function parseTaskSessionPath(pathname: string): string | null {
  const match = pathname.match(/^\/agent\/tasks\/([^/]+)\/session$/i);
  const taskId = match?.[1];
  return taskId && isValidUUID(taskId) ? taskId : null;
}
