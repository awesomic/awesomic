import { legacyTaskKindSql } from "@/projects/chat-access.ts";
/**
 * Public user profile route handlers.
 *
 * GET   /users/:id/profile           — public profile (name, avatar, agent time). (public, optional-auth)
 * GET   /users/:id/showcase          — the user's own published gallery items. (public, optional-auth)
 * PATCH /users/:id/showcase/reorder  — owner reorders their showcase. (auth, owner-only)
 *
 * Privacy: when `users.profile_public = false`, both read endpoints 404 for
 * everyone except the owner (404, not 403, so a private profile is
 * indistinguishable from a non-existent one). A creator the viewer blocked is
 * the same 404 for that viewer. Only public, non-leaking fields
 * are ever returned — never email, role, team, or stripe ids.
 */

import { isValidAgentModelId } from "@/agent/message-execution-context.ts";
import { type AgentRun, agentActivityByDay, favouriteThisWeek, longestRun } from "@/api/lib/agent-activity-stats.ts";
import { publicGalleryItemVisible } from "@/api/lib/gallery-public-eligibility.ts";
import { mapPublicItemRow, publicGalleryItemSelect } from "@/api/lib/gallery-public-item-query.ts";
import { notBlockedByViewer } from "@/api/lib/user-blocks.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { ForbiddenError, NotFoundError, ValidationError } from "@/shared/index.ts";
import { galleryViewerHeaders, galleryViewerId } from "./gallery-likes.ts";

const UUID_REGEX = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

/**
 * Start of the grid's window, in UTC: the Sunday 52 weeks before this week's.
 * One expression for every query the card shows, so the run time and the token
 * total always cover the same year.
 */
const ACTIVITY_WINDOW_START_SQL = `(
  date_trunc('day', NOW() AT TIME ZONE 'UTC')
    - make_interval(days => EXTRACT(DOW FROM NOW() AT TIME ZONE 'UTC')::int, weeks => 52)
) AT TIME ZONE 'UTC'`;

/**
 * One user's agent runs over the last year, for the Activity card. The window
 * starts on the Sunday 52 weeks before the current UTC week's Sunday — the
 * first day of the profile grid (`buildActivityCalendar`, 53 weeks) — so the
 * header total covers exactly the days the grid shows. Time is credited to the
 * task's creator, as the old prompt count was.
 *
 * A run starts at a user row (a prompt, or an answer to an agent question) and
 * ends at the agent's last own output (assistant or tool row) before the next
 * user row. Time spent waiting on the user is therefore never counted, and late
 * system rows (lifecycle, recovery errors) cannot stretch a run. Day totals,
 * the longest run, peaks and the favourite model are derived in
 * `api/lib/agent-activity-stats.ts`.
 *
 * A cross-chat post note (`content.agentPost`, written by
 * `projects/project-chats.ts`) is an assistant row that another chat's agent
 * writes into this chat, possibly weeks after its last prompt and before the
 * user row of the turn that delivers it. It is not the output of this chat's
 * last prompt, so it never ends a run; counted, it stretched that run from the
 * old prompt to the post (a "longest run" of 1.7 months).
 *
 * Only user/assistant/tool messages inside the window are read, through the
 * `agent_messages (session_id, created_at)` index, so a profile view costs one
 * year of a user's conversation, not their whole history. Content is read only
 * for assistant text rows (the post check) and this week's user rows (the
 * model the user picked).
 */
const AGENT_RUNS_SQL = `
  WITH messages AS (
    SELECT am.session_id, am.role, am.created_at,
           COUNT(*) FILTER (WHERE am.role = 'user')
             OVER (PARTITION BY am.session_id ORDER BY am.seq) AS run_no,
           CASE WHEN am.role = 'user' AND am.created_at > NOW() - INTERVAL '7 days'
                THEN am.content->'executionContext' END AS execution_context
    FROM (SELECT * FROM tasks t WHERE ${legacyTaskKindSql("t")}) t
    JOIN agent_sessions s ON s.task_id = t.id
    JOIN agent_messages am ON am.session_id = s.id
    WHERE t.created_by = $1
      AND am.role IN ('user', 'assistant', 'tool')
      AND CASE WHEN am.role = 'assistant' AND am.message_type = 'message'
               THEN NOT am.content ? 'agentPost' ELSE TRUE END
      AND am.created_at >= ${ACTIVITY_WINDOW_START_SQL}
  )
  SELECT (EXTRACT(EPOCH FROM MIN(created_at)) * 1000)::float8 AS started_ms,
         (EXTRACT(EPOCH FROM MAX(created_at) FILTER (WHERE role IN ('assistant', 'tool'))) * 1000)::float8 AS ended_ms,
         MAX(COALESCE(execution_context->>'requestedModel', execution_context->>'model')) AS model,
         MAX(COALESCE(execution_context->>'requestedProvider', execution_context->>'provider')) AS provider
  FROM messages
  WHERE run_no > 0
  GROUP BY session_id, run_no`;

/**
 * Every token of the turns this user ran over the grid's window: input, output
 * and both cache kinds, as recorded per turn in `usage_records` (attributed to
 * the turn's actor, while the grid credits time to the chat's creator). It shares
 * the grid's window start, so it covers the same year. Owner-only: it tracks
 * spend, so a visitor never gets it.
 *
 * The output share is read separately below, for the token speed.
 */
const AGENT_TOKENS_SQL = `
  SELECT COALESCE(SUM(input_tokens::bigint + output_tokens + cache_creation_input_tokens + cache_read_input_tokens), 0)::float8
           AS total_tokens
  FROM usage_records
  WHERE user_id = $1
    AND type = 'token'
    AND recorded_at >= ${ACTIVITY_WINDOW_START_SQL}`;

/**
 * Output tokens of the turns in this user's chats over the grid's window: divided
 * by the year's agent time it is the card's token speed. It is credited the way
 * the time is — to the chat's creator, through the turn's session — so both sides
 * of the division count the same runs (the token total above credits the turn's
 * actor instead, and a shared chat would skew the speed). All tokens would not do:
 * cache reads dominate them and would claim thousands a second. Owner-only, like
 * the total; `idx_usage_records_session` serves the join.
 */
const AGENT_OUTPUT_TOKENS_SQL = `
  SELECT COALESCE(SUM(ur.output_tokens::bigint), 0)::float8 AS output_tokens
  FROM tasks t
  JOIN agent_sessions s ON s.task_id = t.id
  JOIN usage_records ur ON ur.session_id = s.id
  WHERE t.created_by = $1
    AND ur.type = 'token'
    AND ur.recorded_at >= ${ACTIVITY_WINDOW_START_SQL}`;

interface ProfileRow {
  id: string;
  name: string | null;
  avatar_url: string | null;
  profile_public: boolean;
  created_at: string;
}

interface AgentRunRow {
  started_ms: number;
  ended_ms: number | null;
  model: string | null;
  provider: string | null;
}

const AGENT_PROVIDERS = new Set(["claude", "codex", "opencode", "cursor"]);

/** Content JSON is unconstrained: keep only a well-formed model id and a known agent. */
function toAgentRun(row: AgentRunRow): AgentRun {
  return {
    startedAt: row.started_ms,
    endedAt: row.ended_ms,
    model: isValidAgentModelId(row.model) ? row.model : null,
    provider: row.provider && AGENT_PROVIDERS.has(row.provider) ? row.provider : null,
  };
}

/**
 * A showcase card is the same public Trends card served everywhere else
 * (counts, models, description, author), so the profile Showcase tab reuses
 * GalleryCard verbatim. `sortOrder` carries the position in the owner's
 * personal order, NOT the global trends order. The public mapper is an
 * allow-list: no email, reviewer, source link or frozen-copy URL.
 */
function mapShowcaseRow(row: Record<string, unknown>, position: number) {
  return { ...mapPublicItemRow(row), sortOrder: position };
}

export function createUserProfileHandlers(pool: PgPool) {
  function requireUuid(userId: string): void {
    if (!UUID_REGEX.test(userId)) {
      // Treat a malformed id like a missing profile rather than a 400 — the URL
      // space is public and should not differentiate "bad shape" from "absent".
      throw new NotFoundError("profile", userId);
    }
  }

  function isOwner(ctx: AuthContext, userId: string): boolean {
    return ctx.userId !== "" && ctx.userId === userId;
  }

  /** Load a non-disabled user and enforce visibility, or throw NotFound. */
  async function loadVisibleProfile(ctx: AuthContext, userId: string): Promise<ProfileRow> {
    const result = await pool.query<ProfileRow>(
      `SELECT id, name, avatar_url, profile_public, created_at
       FROM users WHERE id = $1 AND disabled = FALSE AND ${notBlockedByViewer("users.id", 2)}`,
      [userId, ctx.userId || null],
    );
    const user = result.rows[0];
    if (!user) throw new NotFoundError("profile", userId);
    if (!user.profile_public && !isOwner(ctx, userId)) {
      throw new NotFoundError("profile", userId);
    }
    return user;
  }

  /**
   * GET /users/:id/profile
   */
  async function handleGetProfile(_req: Request, ctx: AuthContext, userId: string): Promise<Response> {
    requireUuid(userId);
    const user = await loadVisibleProfile(ctx, userId);

    const runs = (await pool.query<AgentRunRow>(AGENT_RUNS_SQL, [userId])).rows.map(toAgentRun);
    const days = agentActivityByDay(runs);
    const favourite = favouriteThisWeek(runs, Date.now());
    const longest = longestRun(runs);
    const owner = isOwner(ctx, userId);
    const [totalTokens, outputTokens] = owner
      ? await Promise.all([
          pool.query<{ total_tokens: number }>(AGENT_TOKENS_SQL, [userId]),
          pool.query<{ output_tokens: number }>(AGENT_OUTPUT_TOKENS_SQL, [userId]),
        ])
      : [null, null];

    return jsonResponse({
      profile: {
        id: user.id,
        name: user.name,
        avatarUrl: user.avatar_url,
        profilePublic: user.profile_public,
        isOwner: owner,
        joinedAt: user.created_at,
        totalAgentSeconds: days.reduce((sum, d) => sum + d.seconds, 0),
        longestRunSeconds: longest.seconds,
        longest_run_date: longest.date,
        activity: days.map((d) => ({ date: d.date, seconds: d.seconds, peak_agents: d.peakAgents })),
        favourite_this_week: favourite,
        total_tokens: totalTokens ? Number(totalTokens.rows[0]?.total_tokens ?? 0) : null,
        output_tokens: outputTokens ? Number(outputTokens.rows[0]?.output_tokens ?? 0) : null,
      },
    });
  }

  /**
   * GET /users/:id/showcase
   */
  async function handleGetShowcase(_req: Request, ctx: AuthContext, userId: string): Promise<Response> {
    requireUuid(userId);
    // Same visibility gate as the profile — a private profile hides the showcase too.
    await loadVisibleProfile(ctx, userId);

    const viewerId = galleryViewerId(ctx);
    const result = await pool.query(
      `${publicGalleryItemSelect(2)}
       WHERE gi.submitted_by = $1 AND ${publicGalleryItemVisible("gi")}
       ORDER BY gi.showcase_sort_order ASC NULLS LAST, gi.created_at DESC`,
      [userId, viewerId],
    );

    return jsonResponse(
      { items: result.rows.map(mapShowcaseRow), isOwner: isOwner(ctx, userId) },
      200,
      galleryViewerHeaders(viewerId),
    );
  }

  /**
   * PATCH /users/:id/showcase/reorder — owner-only.
   */
  async function handleReorderShowcase(req: Request, ctx: AuthContext, userId: string): Promise<Response> {
    requireUuid(userId);
    if (!isOwner(ctx, userId)) {
      throw new ForbiddenError("You can only reorder your own showcase");
    }

    const obj = await readJsonBody(req);
    const items = Array.isArray(obj.items) ? obj.items : [];
    if (items.length === 0) {
      throw new ValidationError("Items array is required");
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      for (let i = 0; i < items.length; i++) {
        const item = items[i] as Record<string, unknown>;
        if (typeof item.id === "string") {
          // `submitted_by = $3` is defence-in-depth: even a forged id can only
          // ever touch the caller's own rows.
          await client.query(`UPDATE gallery_items SET showcase_sort_order = $1 WHERE id = $2 AND submitted_by = $3`, [
            i,
            item.id,
            ctx.userId,
          ]);
        }
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }

    return jsonResponse({ message: "Reorder complete" });
  }

  return { handleGetProfile, handleGetShowcase, handleReorderShowcase };
}
