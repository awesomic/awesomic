import { legacyTaskKindSql } from "@/projects/chat-access.ts";
import {
  deleteTaskAndPrimaryWorkItem,
  dualWriteTaskWorkItem,
  syncLegacyTaskWorkItem,
} from "@/tasks/work-item-dual-write.ts";
/**
 * Database operations for tasks.
 * Pattern follows comment-store / revision modules.
 */

import pg from "pg";
import { OPEN_BRIEF_PLAN_STATUSES } from "@/agent/brief-planner/planning-progress.ts";
import type { TaskHoldReason } from "@/agent/task-billing-hold.ts";
import { isTaskEngine, type TaskEngine } from "@/agent/task-engine.ts";
import { withDbRetry } from "@/db/db-retry.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  agentMessageTextSql,
  attentionOnlyAgentMessagePredicateSql,
  collapsedTextSql,
  marketplaceReplyAtSql,
  READABLE_AGENT_MESSAGE_TYPE,
  readableAgentMessagePredicateSql,
  readableAgentMessageTextSql,
  readableTaskMessagePredicateSql,
} from "@/lib/readable-chat-message.ts";
import { briefPreviewSql, lastMessagePreviewSql } from "@/lib/task-list-preview.ts";
import { type ChatViewerPredicate, chatViewerPredicateSql, teamMembershipSql } from "@/projects/collaboration.ts";
import { externalTalentChatScopeSql, externalTalentGrantSql } from "@/projects/external-talent-access.ts";
import { WorkerError } from "@/shared/index.ts";
import { createLogger } from "@/shared/logger.ts";

const log = createLogger("task-db");
/** A brief plan still waiting on its client, as SQL literals of the closed `OPEN_BRIEF_PLAN_STATUSES`. */
const OPEN_BRIEF_PLAN_STATUS_SQL = OPEN_BRIEF_PLAN_STATUSES.map((status) => `'${status}'`).join(", ");

/**
 * The client's Agent chat a talent was brought into (Bring a Talent, #4914): tied by
 * `tasks.marketplace_task_id` to a Marketplace task whose primary talent is the viewer. It lists
 * among that talent's own chats; the viewer predicate (the chat scope) still decides access, so
 * the client's other chats never list. Only Agent chats: the Human task lists on the Human tab.
 */
function broughtInTalentChatBranch(userIdx: number): { scope: string } {
  return {
    scope: `(t.source = 'agent' AND t.marketplace_task_id IN (
      SELECT talent_task.marketplace_task_id FROM marketplace_tasks talent_task
       WHERE talent_task.primary_talent_user_id = $${userIdx}::uuid))`,
  };
}

/**
 * `on_hold` is written only by a person moving an agent task on My Tasks
 * (`api/routes/agent-task-move.ts`, migration 315); the agent never writes it.
 */
export type TaskStatus = "draft" | "running" | "review" | "completed" | "failed" | "on_hold";

export interface TaskRow {
  id: string;
  /** Cached AI-generated label. NULL until Haiku backfill completes; UI falls back to brief slice. */
  title: string | null;
  /** Derived from the first user message in task_messages or agent_messages — never stored on the task row. */
  brief: string;
  status: TaskStatus;
  /** Why the task is On hold when the server put it there: 'billing' waits for a plan. Null otherwise. */
  hold_reason: TaskHoldReason | null;
  created_at: Date;
  updated_at: Date;
  team_id: string | null;
  created_by: string | null;
  creator_name: string | null;
  /** Nullable by design (FINAL-PLAN §2.3 #2 — tasks.project_id stays nullable forever so legacy tasks keep working under the flag). */
  project_id: string | null;
  /** Immutable execution engine, fixed at creation (migration 246). Defaults 'classic'. */
  engine: TaskEngine;
  source: "agent" | "human";
  /** Client that created the chat's first user message, or null for Studio-started chats. */
  external_origin?: { client_label: string } | null;
}

export interface TaskWithLatestRun extends TaskRow {
  latest_run: {
    id: string;
    status: string;
    started_at: Date | null;
    ended_at: Date | null;
    parent_run_id: string | null;
    revision_feedback: string | null;
  } | null;
  agent_session: {
    id: string;
    status: string;
    provider: string;
    updated_at: Date;
    last_message_at: Date | null;
  } | null;
  /** Run ID whose artifacts to display (latest completed run with ui_designer step) */
  artifact_run_id: string | null;
  /** Phase name for artifact (e.g. "ui_design" or "design") */
  artifact_phase: string | null;
  /** Whether the latest run used design variations */
  has_variations: boolean;
  /** Whether the task's latest run generated multi-page output (ui_design_p_* phases). */
  has_multi_page: boolean;
  /** Run ID where comments live (original run without parent) */
  comment_run_id: string | null;
  /** Most recent task, message, or run activity for inbox sorting. */
  last_activity_at: Date;
  /**
   * When this chat last held something the reader is waited on for, for the
   * unread marker: a transcript line, a question only they can answer, or a turn
   * that ended in an error. `last_activity_at` answers when the chat was last
   * *touched* and stays the ordering and cursor key; bookkeeping writes move it
   * without adding anything to see, which lit the marker over a chat with
   * nothing to open.
   *
   * For a talent chat it also carries `marketplace_tasks.source_updated_at`,
   * the remote task's own clock, because a talent reply leaves no message row
   * here and the chat's never-archived briefing session would otherwise freeze
   * this instant at the last briefing line.
   *
   * NULL when this chat holds no such local row and no marketplace link.
   * Readers then fall back to `last_activity_at`, because claiming "nothing new
   * since it was created" about a chat we cannot see into would mark it read
   * forever.
   */
  content_at: Date | null;
  /** Authenticated task-preview URL. For a failed refresh this remains the last good image. */
  thumbnail_url: string | null;
  preview_captured_at: Date | null;
  preview_status: "ready" | "blank" | "failed" | null;
  preview_source: "screenshot" | "collage" | "generated" | null;
  preview_content_kinds: string[];
  preview_source_content_hash: string | null;
  /**
   * When preview backfill last wrote or checked this row (`task_preview_screenshots.updated_at`).
   * Server bookkeeping: list routes drop it with `withoutPreviewBookkeeping`.
   */
  preview_checked_at: Date | null;
  last_good_thumbnail_url: string | null;
  /** When the viewer last acknowledged this chat, or null when they never did. */
  read_activity_at: Date | null;
  /**
   * The client's team name, only when the viewer works in this chat's project through
   * the Marketplace grant alone (a Human task's primary talent); null otherwise.
   */
  client_name: string | null;
  /**
   * The teammate a person assigned this task to (`POST /teammate-tasks`), or null. Null too when
   * that person left the task's team; `assigned_to` still says the task was assigned.
   */
  assignee: { id: string; name: string | null; avatar_url: string | null } | null;
  /** `tasks.assigned_to` as stored (migration 370): set on every assigned task, departed assignee included. */
  assigned_to: string | null;
  /** Who assigned it, for the assignee's "From <name>"; null on a task nobody assigned. */
  created_by_user: { id: string; name: string | null; avatar_url: string | null } | null;
  /** Newest message text in the chat, trimmed for a one-line list preview. */
  last_message: string | null;
  /** Who wrote that newest message: 'user' for a human, an agent role otherwise. */
  last_message_role: string | null;
  last_message_author_name: string | null;
  last_message_author_avatar_url: string | null;
}

export interface TaskWithRuns extends TaskRow {
  /** `tasks.assigned_to` as stored; set on every assigned task, departed assignee included. */
  assigned_to: string | null;
  /** The person it is assigned to, while they are still on the task's team; null otherwise. */
  assignee: { id: string; name: string | null; avatar_url: string | null; job_title: string | null } | null;
  /** Who assigned it; null on a task nobody assigned. */
  created_by_user: { id: string; name: string | null; avatar_url: string | null } | null;
  runs: Array<{
    id: string;
    status: string;
    started_at: Date | null;
    ended_at: Date | null;
    parent_run_id: string | null;
  }>;
}

interface TaskListViewer {
  userId: string | null;
  userRole: string;
  teamId: string | null;
  teamRole: string | null;
}

/* Preview rows store worker-root-relative paths (`/artifacts/task-previews/…`),
 * but browsers only reach the worker through the `/api` gateway — Caddy and the
 * Vite dev proxy both strip that prefix. Decorate at this read boundary so every
 * stored row (including pre-fix ones) leaves the API as a reachable URL. */
export function publicTaskPreviewUrl(stored: string | null, capturedAt?: Date | string | null): string | null {
  if (!stored) return null;
  const publicUrl = stored.startsWith("/artifacts/") ? `/api${stored}` : stored;
  if (!capturedAt) return publicUrl;

  const capturedAtMs = capturedAt instanceof Date ? capturedAt.getTime() : new Date(capturedAt).getTime();
  if (!Number.isFinite(capturedAtMs)) return publicUrl;

  const separator = publicUrl.includes("?") ? "&" : "?";
  return `${publicUrl}${separator}v=${capturedAtMs}`;
}

/** A new chat answers within these bounds even when its project row is locked. */
export const TASK_CREATE_LOCK_TIMEOUT_MS = 5_000;
export const TASK_CREATE_STATEMENT_TIMEOUT_MS = 10_000;
/**
 * A Recents search reads chat message text with an unanchored ILIKE (no trigram
 * index yet), so a broad pattern on a large account could hold a pooled
 * connection for a long time. Past this bound the search answers with an error
 * instead.
 */
export const TASK_SEARCH_STATEMENT_TIMEOUT_MS = 5_000;
const PG_LOCK_NOT_AVAILABLE = "55P03";
const PG_QUERY_CANCELED = "57014";
const CREATED_TASK_COLUMNS = `id, title, status, hold_reason, created_at, updated_at, team_id, created_by, project_id, engine, source,
                 '' AS brief,
                 NULL::jsonb AS external_origin,
                 (SELECT name FROM users WHERE id = created_by) AS creator_name`;

/** `ILIKE` pattern for a literal substring: `\\`, `%` and `_` in the query match themselves. */
export function taskSearchPattern(search: string): string {
  return `%${search.replace(/[\\%_]/g, "\\$&")}%`;
}

/** A list row as clients receive it: backfill bookkeeping stays on the server. */
export function withoutPreviewBookkeeping<T extends { preview_checked_at: Date | null }>({
  preview_checked_at: _checkedAt,
  ...wire
}: T): Omit<T, "preview_checked_at"> {
  return wire;
}

export function createTaskStore(pool: PgPool) {
  async function create(task: {
    title: string | null;
    description?: string | null;
    id?: string;
    teamId?: string;
    createdBy?: string;
    projectId?: string;
    /** Immutable engine for this task. Omit to take the DB default ('classic'). */
    engine?: TaskEngine;
  }): Promise<TaskRow> {
    const id = task.id ?? crypto.randomUUID();
    const params = [
      id,
      task.title,
      task.teamId ?? null,
      task.createdBy ?? null,
      task.projectId ?? null,
      task.engine ?? "classic",
    ];

    const ownsTransaction = pool instanceof pg.Pool;
    const client = ownsTransaction ? await pool.connect() : pool;
    try {
      if (ownsTransaction) await client.query("BEGIN");
      const result = await client.query<TaskRow>(
        `INSERT INTO tasks (id, title, team_id, created_by, project_id, engine)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING ${CREATED_TASK_COLUMNS}`,
        params,
      );
      const created = result.rows[0];
      if (!created) throw new Error(`task ${id} was not returned after insert`);
      await dualWriteTaskWorkItem(client, id, { description: task.description });
      if (ownsTransaction) await client.query("COMMIT");
      return created;
    } catch (error) {
      if (ownsTransaction) await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      if (ownsTransaction) (client as pg.PoolClient).release();
    }
  }

  /**
   * The `POST /tasks` insert: replay-safe and bounded. The id is derived from
   * the caller's Idempotency-Key, so a client retry returns the row it already
   * made instead of a second draft. The FK check on `projects` waits behind any
   * `FOR UPDATE` holder of the project row; the transaction-local deadlines turn
   * that wait into an honest `PROJECT_BUSY` instead of a request that never
   * answers.
   */
  async function createForRequest(task: {
    id: string;
    title: string | null;
    description?: string | null;
    teamId?: string;
    createdBy: string;
    projectId?: string;
  }): Promise<{ task: TaskRow; replayed: boolean }> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SET LOCAL lock_timeout = '${TASK_CREATE_LOCK_TIMEOUT_MS}ms'`);
      await client.query(`SET LOCAL statement_timeout = '${TASK_CREATE_STATEMENT_TIMEOUT_MS}ms'`);
      const inserted = await client.query<TaskRow>(
        `INSERT INTO tasks (id, title, team_id, created_by, project_id)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (id) DO NOTHING
         RETURNING ${CREATED_TASK_COLUMNS}`,
        [task.id, task.title, task.teamId ?? null, task.createdBy, task.projectId ?? null],
      );
      if (inserted.rows[0]) await dualWriteTaskWorkItem(client, task.id, { description: task.description });
      const row =
        inserted.rows[0] ??
        (await client.query<TaskRow>(`SELECT ${CREATED_TASK_COLUMNS} FROM tasks WHERE id = $1`, [task.id])).rows[0];
      await client.query("COMMIT");
      if (!row) throw new Error(`task ${task.id} vanished during idempotent create`);
      return { task: row, replayed: !inserted.rows[0] };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      const code = (err as { code?: unknown }).code;
      if (code === PG_LOCK_NOT_AVAILABLE || code === PG_QUERY_CANCELED) {
        log.warn("task create hit its deadline", {
          project_id: task.projectId ?? null,
          pg_code: code,
          // Postgres names the blocked statement here (e.g. the projects FK check).
          pg_where: (err as { where?: unknown }).where ?? null,
        });
        throw new WorkerError(
          "This project is busy right now, so the new chat could not be created. Try again in a moment.",
          "PROJECT_BUSY",
          409,
        );
      }
      throw err;
    } finally {
      client.release();
    }
  }

  /** A search read under `TASK_SEARCH_STATEMENT_TIMEOUT_MS`, scoped to its own transaction. */
  async function searchRead(query: string, params: unknown[]): Promise<pg.QueryResult> {
    const timeout = `SET LOCAL statement_timeout = '${TASK_SEARCH_STATEMENT_TIMEOUT_MS}ms'`;
    try {
      // A store built on a client the caller already holds in a transaction
      // (tests, gallery's authority client) sets the bound on that transaction.
      const db: Pick<PgPool, "query"> = pool;
      if (!(pool instanceof pg.Pool)) {
        await db.query(timeout);
        return await db.query(query, params);
      }
      const client = await pool.connect();
      try {
        await client.query("BEGIN READ ONLY");
        await client.query(timeout);
        const result = await client.query(query, params);
        await client.query("COMMIT");
        return result;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    } catch (err) {
      if ((err as { code?: unknown }).code === PG_QUERY_CANCELED) {
        log.warn("task search hit its deadline", { timeout_ms: TASK_SEARCH_STATEMENT_TIMEOUT_MS });
        throw new WorkerError("This search took too long. Try more specific words.", "SEARCH_TIMEOUT", 503);
      }
      throw err;
    }
  }

  async function list(filter?: {
    status?: string[];
    teamId?: string;
    /**
     * AND-scoped predicate on `tasks.created_by`. Mutually exclusive in spirit with
     * `orCreatedBy` — pass one or the other, not both.
     */
    createdBy?: string;
    /**
     * OR-scoped predicate on `tasks.created_by`, combined with `teamId` as
     * `(t.team_id = $teamId OR t.created_by = $orCreatedBy)`. Defends the
     * default `GET /tasks` view against orphaned tasks: the `personal-team
     * fallback` from 2026-05-06 silently moved teamless users into a fresh
     * personal team, hiding tasks they had created in their previous team.
     * Requires `teamId` to take effect; ignored otherwise.
     */
    orCreatedBy?: string;
    /**
     * The user's own tasks: the ones they created and the ones assigned to them
     * (`tasks.assigned_to`). Each side is its own keyset branch, merged in order;
     * no cross-column OR. Not combined with `teamId`.
     */
    ownedBy?: string;
    /**
     * A talent on the Marketplace grant alone: the chats tied to the Human tasks they are the
     * primary talent of (those tasks themselves and the chats migration 382 ties to them) are
     * the only project chats `externalTalentChatScopeSql` lets them see, so the list reads
     * those two sets by index instead of walking every chat of a big client project. It only
     * bounds the read: `viewer` still decides each row. Not combined with `teamId` or `ownedBy`.
     */
    marketplaceTalentOf?: string;
    /** Only tasks a person assigned (`assigned`) or only the rest (`unassigned`). */
    assignment?: "assigned" | "unassigned";
    /**
     * With `ownedBy`: also the tasks this user follows (`task_notification_followers.following`:
     * they wrote in it, were tagged, or chose Follow) — "My chats". A third keyset branch beside
     * the creator and assignee ones; ignored without `ownedBy`.
     */
    orFollowedBy?: string;
    projectId?: string;
    limit?: number;
    cursor?: {
      lastActivityAt: Date;
      id: string;
    };
    viewer?: TaskListViewer;
    /**
     * Case-insensitive substring of the title or of a chat line a person can
     * read. Narrows the same scoped list; it never widens what the viewer sees.
     */
    search?: string;
    /** Viewer whose chat read receipts decorate the rows. */
    readerId?: string | null;
    /** Include chats the user archived; the default hides them everywhere. */
    includeArchived?: boolean;
    /** Hide chats this user explicitly unfollowed, so other people's activity cannot resurface them in Recents. */
    hideUnfollowedBy?: string;
    /** Only chats this user starred (`chat_pins`). A star is personal, so it never widens the scope above. */
    pinnedBy?: string;
    source?: "agent" | "human";
    /**
     * Only tasks held for one of these reasons (`tasks.hold_reason`), before the page is taken.
     * Unlike `status`, an empty list matches no task.
     */
    holdReasons?: readonly TaskHoldReason[];
    /**
     * Only Talent tasks whose brief has not reached the Marketplace yet and that are not waiting for
     * a plan (those are `holdReasons`' cards), before the page is taken. A draft its client put On
     * hold stays: it is still their brief.
     */
    openHumanBrief?: boolean;
  }): Promise<TaskWithLatestRun[]> {
    const params: unknown[] = [];
    // A condition is SQL, or the viewer predicate, whose form each branch picks (see `branchSql`).
    const conditions: (string | ChatViewerPredicate)[] = [];
    let readReceiptSelect = "NULL::timestamptz AS read_activity_at";
    let readReceiptJoin = "";
    if (filter?.readerId) {
      params.push(filter.readerId);
      readReceiptSelect = "crr.last_read_activity_at AS read_activity_at";
      readReceiptJoin = `LEFT JOIN chat_read_receipts crr ON crr.task_id = t.id AND crr.user_id = $${params.length}::uuid`;
    }

    // The client's name for a talent on the grant, which needs the viewer's parameter (set below).
    let clientNameSelect = "NULL::text AS client_name";
    const decorationsQuery = (clientName: string) => `
      SELECT
        ${readReceiptSelect},
        ${clientName},
        t.id, t.title, t.status, t.hold_reason, t.created_at, t.updated_at,
        t.team_id, t.created_by, t.project_id, t.engine, t.source, u.name AS creator_name,
        t.assigned_to, u.avatar_url AS creator_avatar_url,
        assignee.id AS assignee_id, assignee.name AS assignee_name, assignee.avatar_url AS assignee_avatar_url,
        ${briefPreviewSql("COALESCE(fm.content, fam.content, '')")} AS brief,
        CASE
          WHEN fam.client_label IS NOT NULL
            THEN jsonb_build_object('client_label', fam.client_label)
          ELSE NULL
        END AS external_origin,
        ags.id AS agent_session_id,
        ags.status AS agent_session_status,
        ags.provider AS agent_session_provider,
        ags.updated_at AS agent_session_updated_at,
        ags.last_message_at AS agent_session_last_message_at,
        lr.id AS lr_id, lr.status AS lr_status, lr.started_at AS lr_started_at,
        lr.ended_at AS lr_ended_at, lr.parent_run_id AS lr_parent_run_id,
        lr.revision_feedback AS lr_revision_feedback,
        ar.id AS ar_id, ar.artifact_phase,
        COALESCE(vr.has_variations, false) AS has_variations,
        COALESCE(mp.has_multi_page, false) AS has_multi_page,
        cr.id AS cr_id,
        COALESCE(tps.thumbnail_url, tps.last_good_thumbnail_url) AS thumbnail_url,
        tps.captured_at AS preview_captured_at,
        tps.status AS preview_status,
        tps.source AS preview_source,
        COALESCE(tps.content_kinds, '{}'::text[]) AS preview_content_kinds,
        tps.source_content_hash AS preview_source_content_hash,
        tps.updated_at AS preview_checked_at,
        tps.last_good_thumbnail_url,
        bt.last_activity_at AS last_activity_at,
        GREATEST(lastmsg.created_at, attention.created_at, ${marketplaceReplyAtSql("marketplace_link")}) AS content_at,
        lastmsg.text AS last_message,
        lastmsg.role AS last_message_role,
        COALESCE(lastmsg.author_name, CASE WHEN lastmsg.role = 'user' THEN u.name END) AS last_message_author_name,
        COALESCE(
          lastmsg.author_avatar_url,
          CASE WHEN lastmsg.role = 'user' THEN u.avatar_url END
        ) AS last_message_author_avatar_url
      FROM bounded_tasks bt
      JOIN tasks t ON t.id = bt.id
      ${readReceiptJoin}
      LEFT JOIN users u ON u.id = t.created_by
      -- An assignee who has left the task's team no longer holds it: the card shows no teammate.
      LEFT JOIN users assignee
        ON assignee.id = t.assigned_to
       AND ${teamMembershipSql("t.team_id", "t.assigned_to")}
      LEFT JOIN LATERAL (
        SELECT content
        FROM task_messages
        WHERE task_id = t.id AND role = 'user' AND message_type = 'text'
        ORDER BY created_at ASC
        LIMIT 1
      ) fm ON true
      LEFT JOIN LATERAL (
        SELECT
          CASE
            WHEN jsonb_typeof(am.content) = 'object' THEN NULLIF(am.content->>'text', '')
            WHEN jsonb_typeof(am.content) = 'string' THEN NULLIF(am.content #>> '{}', '')
            ELSE NULL
          END AS content,
          NULLIF(am.content->'author'->'via'->>'clientLabel', '') AS client_label
        FROM agent_messages am
        JOIN agent_sessions s ON s.id = am.session_id
        WHERE s.task_id = t.id
          AND am.role = 'user'
          AND am.message_type = 'message'
        ORDER BY am.created_at ASC, am.seq ASC
        LIMIT 1
      ) fam ON true
      LEFT JOIN LATERAL (
        SELECT s.id, s.status, s.provider, s.updated_at, s.last_message_at
        FROM agent_sessions s
        WHERE s.task_id = t.id
          AND s.status != 'archived'
        ORDER BY COALESCE(s.last_message_at, s.updated_at, s.created_at) DESC
        LIMIT 1
      ) ags ON true
      -- One newest usable candidate per source, then a two-row comparison.
      -- Unioning every historical message first and sorting that would walk a
      -- whole agent transcript for every row of a Recents page.
      LEFT JOIN LATERAL (
        SELECT
          ${lastMessagePreviewSql("candidate.text")} AS text,
          candidate.role,
          candidate.author_name,
          candidate.author_avatar_url,
          candidate.created_at
        FROM (
          (
            SELECT
              ${readableAgentMessageTextSql("am")} AS text,
              am.role,
              am.content->'author'->>'name' AS author_name,
              am.content->'author'->>'avatarUrl' AS author_avatar_url,
              am.created_at
            FROM agent_messages am
            JOIN agent_sessions s ON s.id = am.session_id
            WHERE s.task_id = t.id
              AND s.status != 'archived'
              AND ${readableAgentMessagePredicateSql("am")}
            ORDER BY am.created_at DESC
            LIMIT 1
          )
          UNION ALL
          (
            SELECT
              ${collapsedTextSql("tm.content")} AS text,
              tm.role,
              NULL::text AS author_name,
              NULL::text AS author_avatar_url,
              tm.created_at
            FROM task_messages tm
            WHERE tm.task_id = t.id
              AND ${readableTaskMessagePredicateSql("tm")}
            ORDER BY tm.created_at DESC
            LIMIT 1
          )
        ) candidate
        ORDER BY candidate.created_at DESC
        LIMIT 1
      ) lastmsg ON true
      -- The rows that mean the chat is waiting on its reader without carrying a
      -- preview line: a question only they can answer, a turn that ended in an
      -- error. They must not join the preview above, which renders text, but the
      -- unread marker has to see them, or a chat blocked on a question reads as
      -- fully read. Selects created_at only, so it never detoasts content.
      LEFT JOIN LATERAL (
        SELECT MAX(am.created_at) AS created_at
        FROM agent_messages am
        JOIN agent_sessions s ON s.id = am.session_id
        WHERE s.task_id = t.id
          AND s.status != 'archived'
          AND ${attentionOnlyAgentMessagePredicateSql("am")}
      ) attention ON true
      -- A talent chat's replies live in the marketplace, so its own clock is
      -- the third term of content_at. It cannot be left to the NULL fallback:
      -- the human_briefing session is never archived, so the briefing lines
      -- keep answering and freeze the instant, while a talent reply writes no
      -- message row here at all. Primary-key join; NULL for every other chat,
      -- which GREATEST ignores.
      LEFT JOIN marketplace_tasks marketplace_link ON marketplace_link.task_id = t.id
      LEFT JOIN LATERAL (
        SELECT r.id, r.status, r.started_at, r.ended_at, r.parent_run_id, r.revision_feedback
        FROM runs r
        WHERE r.task_id = t.id
        ORDER BY r.started_at DESC
        LIMIT 1
      ) lr ON true
      LEFT JOIN LATERAL (
        SELECT r.id, s.phase AS artifact_phase
        FROM runs r
        JOIN steps s ON s.run_id = r.id
          AND s.role = 'ui_designer'
          AND s.status = 'completed'
          AND s.output::text LIKE '%artifact_path%'
        WHERE r.task_id = t.id
          AND r.status = 'completed'
        ORDER BY r.started_at DESC,
                 CASE WHEN s.phase = 'polish' THEN 0
                      WHEN s.phase = 'ui_design_p_index' THEN 1
                      WHEN s.phase ~ '^ui_design_p_' THEN 2
                      WHEN s.phase ~ '^ui_design_v[0-9]+$' THEN 4
                      ELSE 3
                 END,
                 s.ended_at DESC NULLS LAST
        LIMIT 1
      ) ar ON true
      LEFT JOIN LATERAL (
        SELECT EXISTS(
          SELECT 1 FROM steps s
          JOIN runs r ON r.id = s.run_id
          WHERE r.task_id = t.id AND s.phase ~ '^ui_design_v[0-9]+$'
        ) AS has_variations
      ) vr ON true
      LEFT JOIN LATERAL (
        SELECT EXISTS(
          SELECT 1 FROM steps s
          JOIN runs r ON r.id = s.run_id
          WHERE r.task_id = t.id AND s.phase ~ '^ui_design_p_'
        ) AS has_multi_page
      ) mp ON true
      LEFT JOIN LATERAL (
        SELECT r.id
        FROM runs r
        WHERE r.task_id = t.id
          AND r.parent_run_id IS NULL
          AND r.status = 'completed'
        ORDER BY r.started_at DESC
        LIMIT 1
      ) cr ON true
      LEFT JOIN task_preview_screenshots tps ON tps.task_id = t.id
    `;

    if (!filter?.includeArchived) {
      conditions.push("t.archived_at IS NULL");
    }

    if (filter?.assignment) {
      conditions.push(filter.assignment === "assigned" ? "t.assigned_to IS NOT NULL" : "t.assigned_to IS NULL");
    }

    if (filter?.source) {
      params.push(filter.source);
      conditions.push(`t.source = $${params.length}`);
    }

    if (filter?.holdReasons) {
      params.push([...filter.holdReasons]);
      conditions.push(`t.hold_reason = ANY($${params.length}::text[])`);
    }

    if (filter?.openHumanBrief) {
      conditions.push(`EXISTS (SELECT 1 FROM marketplace_human_briefs b
         WHERE b.task_id = t.id AND b.remote_task_id IS NULL
           AND b.state IN ('needs_input','briefing','ready','submitting','failed'))
        AND NOT EXISTS (SELECT 1 FROM marketplace_tasks mt WHERE mt.task_id = t.id)
        AND t.hold_reason IS NULL`);
    }

    if (filter?.status && filter.status.length > 0) {
      const placeholders = filter.status.map((_, i) => `$${params.length + i + 1}`).join(", ");
      conditions.push(`t.status IN (${placeholders})`);
      params.push(...filter.status);
    } else {
      // Hide only empty draft ghosts (pre-refactor rows with no messages and
      // no run). Since migration 047 dropped eager-draft creation + cleaned up
      // legacy empties, a `draft` task with any task_message is a real in-
      // progress brief-chat session — must stay visible in the sidebar so the
      // user can return to it while the brief agent is still running. A draft
      // the brief planner waits on has neither until its build, but it is a
      // real task too (AWE-246): its open plan keeps it listed. The statuses are
      // the named constant, inlined as literals so every later placeholder of
      // this shared filter keeps its number.
      conditions.push(`(
        t.status != 'draft'
        OR EXISTS (SELECT 1 FROM task_messages tm WHERE tm.task_id = t.id)
        OR EXISTS (SELECT 1 FROM agent_sessions s WHERE s.task_id = t.id AND s.status != 'archived')
        OR EXISTS (SELECT 1 FROM task_brief_plans p WHERE p.task_id = t.id AND p.status IN (${OPEN_BRIEF_PLAN_STATUS_SQL}))
      )`);
    }

    // Access branches. The default view is "my team's chats OR chats I
    // created"; one OR across two columns defeats both keyset indexes, so each
    // side is its own range read over (team_id | created_by, last_activity_at
    // DESC, id DESC) (migration 322), bounded to the page, then merged.
    // Each branch is a candidate read; `projectIdsSql`, when a branch has it, holds the projects of
    // every chat it reads, so the viewer predicate checks them once per statement (below).
    const branches: { scope: string; projectIdsSql?: string }[] = [];
    if (filter?.teamId) {
      params.push(filter.teamId);
      branches.push({ scope: `t.team_id = $${params.length}` });
      // A chat a Marketplace talent started in one of this team's projects is filed under
      // the talent's own team (migration 382), so the team's branch above misses it. Read
      // through this team's projects, so the cost follows the team's own chats.
      branches.push({
        scope: `(
        t.project_id IN (SELECT client_project.id FROM projects client_project
                          WHERE client_project.team_id = $${params.length}::uuid)
        AND t.marketplace_task_id IS NOT NULL
        AND t.team_id IS DISTINCT FROM $${params.length}::uuid
      )`,
      });
      if (filter.orCreatedBy) {
        params.push(filter.orCreatedBy);
        branches.push({ scope: `t.created_by = $${params.length}` });
        branches.push(broughtInTalentChatBranch(params.length));
      }
    } else if (filter && filter.ownedBy !== undefined) {
      // Created by them, or assigned to them: two index range reads (migration 322's
      // created_by index, migration 374's assigned_to index), merged by the outer page.
      params.push(filter.ownedBy);
      branches.push(
        { scope: `t.created_by = $${params.length}` },
        { scope: `t.assigned_to = $${params.length}` },
        broughtInTalentChatBranch(params.length),
      );
      // `!== undefined`, not truthiness: an empty id must still scope (and fail), never drop the scope.
      if (filter.orFollowedBy !== undefined) {
        params.push(filter.orFollowedBy);
        // Read whole before the page is taken, so a per-chat project check here would be paid
        // (and priced) once per followed chat: their projects are checked as one set instead.
        branches.push({
          scope: `t.id = ANY (ARRAY(
          SELECT followed.task_id
            FROM task_notification_followers followed
           WHERE followed.user_id = $${params.length}::uuid
             AND followed.following = TRUE
        ))`,
          projectIdsSql: `
              SELECT followed_task.project_id
                FROM task_notification_followers followed
                JOIN tasks followed_task ON followed_task.id = followed.task_id
               WHERE followed.user_id = $${params.length}::uuid
                 AND followed.following = TRUE
                 AND followed_task.project_id IS NOT NULL
                 AND ${legacyTaskKindSql("followed_task")}
            `,
        });
      }
    } else if (filter?.marketplaceTalentOf !== undefined) {
      params.push(filter.marketplaceTalentOf);
      branches.push(
        {
          scope: `t.id IN (SELECT talent_task.task_id FROM marketplace_tasks talent_task
                   WHERE talent_task.primary_talent_user_id = $${params.length}::uuid)`,
        },
        {
          scope: `t.marketplace_task_id IN (SELECT talent_task.marketplace_task_id FROM marketplace_tasks talent_task
                                    WHERE talent_task.primary_talent_user_id = $${params.length}::uuid)`,
        },
      );
    }

    if (filter && "createdBy" in filter) {
      params.push(filter.createdBy);
      conditions.push(`t.created_by = $${params.length}`);
    }

    if (filter?.hideUnfollowedBy) {
      params.push(filter.hideUnfollowedBy);
      conditions.push(`NOT EXISTS (
        SELECT 1
          FROM task_notification_followers unfollowed
         WHERE unfollowed.task_id = t.id
           AND unfollowed.user_id = $${params.length}::uuid
           AND unfollowed.following = FALSE
      )`);
    }

    if (filter?.pinnedBy) {
      params.push(filter.pinnedBy);
      conditions.push(`EXISTS (
        SELECT 1
          FROM chat_pins pin
         WHERE pin.task_id = t.id
           AND pin.user_id = $${params.length}::uuid
      )`);
    }

    if (filter?.projectId) {
      params.push(filter.projectId);
      conditions.push(`t.project_id = $${params.length}`);
    }

    if (filter?.search) {
      params.push(taskSearchPattern(filter.search));
      const patternIdx = params.length;
      // Only transcript lines match: tool calls, thinking and file writes would
      // match on noise. `message_type` comes first so each chat's lookup can use
      // migration 231's partial index instead of walking every row it holds.
      conditions.push(`(
        COALESCE(t.title, '') ILIKE $${patternIdx} ESCAPE '\\'
        OR EXISTS (
          SELECT 1
            FROM agent_sessions search_session
            JOIN agent_messages search_message ON search_message.session_id = search_session.id
           WHERE search_session.task_id = t.id
             AND search_message.message_type = '${READABLE_AGENT_MESSAGE_TYPE}'
             AND ${agentMessageTextSql("search_message.content")} ILIKE $${patternIdx} ESCAPE '\\'
        )
        OR EXISTS (
          SELECT 1
            FROM task_messages search_task_message
           WHERE search_task_message.task_id = t.id
             AND ${readableTaskMessagePredicateSql("search_task_message")}
             AND search_task_message.content ILIKE $${patternIdx} ESCAPE '\\'
        )
      )`);
    }

    // Project deletion archives the project but deliberately retains its task
    // history. Personal and team task feeds power Recents, so they must not
    // let the task creator bypass that archived-project boundary. Project
    // task routes have their own active-project authorization gate and do not
    // pass a viewer or creator-scoped filter.
    const requiresActiveProject =
      filter?.viewer !== undefined ||
      filter?.createdBy !== undefined ||
      filter?.orCreatedBy !== undefined ||
      filter?.ownedBy !== undefined;
    if (requiresActiveProject) {
      conditions.push(`(
        t.project_id IS NULL
        OR EXISTS (
          SELECT 1
            FROM projects active_project
           WHERE active_project.id = t.project_id
             AND active_project.status = 'active'
        )
      )`);
    }

    if (filter?.viewer && filter.viewer.userRole !== "admin") {
      params.push(filter.viewer.userId, filter.viewer.teamId, filter.viewer.teamRole);
      const userIdx = params.length - 2;
      conditions.push(
        chatViewerPredicateSql("t", `$${userIdx}::uuid`, `$${params.length - 1}::uuid`, `$${params.length}::text`),
      );
      // A talent on the Marketplace grant alone sees only their task's chats in that project.
      conditions.push(externalTalentChatScopeSql("t", `$${userIdx}::uuid`));
      // A talent on the Marketplace grant alone sees which client a project chat belongs to.
      clientNameSelect = `(
        SELECT client_team.name
          FROM projects client_project
          JOIN teams client_team ON client_team.id = client_project.team_id
         WHERE client_project.id = t.project_id
           AND NOT ${teamMembershipSql("client_project.team_id", `$${userIdx}::uuid`)}
           AND ${externalTalentGrantSql("client_project.id", `$${userIdx}::uuid`)}
      ) AS client_name`;
    }

    if (filter?.cursor) {
      params.push(filter.cursor.lastActivityAt, filter.cursor.id);
      conditions.push(`(t.last_activity_at, t.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
    }

    let pageLimit = "";
    if (typeof filter?.limit === "number") {
      params.push(filter.limit);
      pageLimit = `LIMIT $${params.length}`;
    }

    // `tasks.last_activity_at` is the canonical chat activity (definition and
    // write boundary: migration 322), so "newest N" is an index range read and
    // the expensive decorations below run for the page rows only.
    const branchSql = (branches.length > 0 ? branches : [null]).map((branch) => {
      // Branches read by an index stop at the page, so each chat checks its own project.
      const branchConditions = conditions.map((condition) => {
        if (typeof condition === "string") return condition;
        return branch?.projectIdsSql ? condition.forProjects(branch.projectIdsSql) : condition.perChat;
      });
      const where = [legacyTaskKindSql("t"), ...(branch ? [branch.scope] : []), ...branchConditions];
      return `(
          SELECT t.id, t.last_activity_at
            FROM tasks t
           ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
           ORDER BY t.last_activity_at DESC, t.id DESC
           ${pageLimit}
        )`;
    });
    const query = `
      WITH bounded_tasks AS MATERIALIZED (
        SELECT candidate.id, candidate.last_activity_at
          FROM (
            ${branchSql.join("\n            UNION\n            ")}
          ) candidate
         ORDER BY candidate.last_activity_at DESC, candidate.id DESC
         ${pageLimit}
      )
      ${decorationsQuery(clientNameSelect)}
      ORDER BY bt.last_activity_at DESC, bt.id DESC
    `;

    // The Recents feed is an idempotent read. A PostgreSQL restart can leave a
    // stale socket in the pool for one request; retrying this query is safe and
    // lets the pool replace that socket instead of returning a 500 to /tasks.
    const result = await withDbRetry(() => (filter?.search ? searchRead(query, params) : pool.query(query, params)));
    return result.rows.map((row: Record<string, unknown>) => ({
      id: row.id as string,
      title: (row.title as string) ?? null,
      brief: (row.brief as string) ?? "",
      status: row.status as TaskStatus,
      hold_reason: (row.hold_reason as TaskHoldReason | null) ?? null,
      created_at: row.created_at as Date,
      updated_at: row.updated_at as Date,
      team_id: (row.team_id as string) ?? null,
      created_by: (row.created_by as string) ?? null,
      creator_name: (row.creator_name as string) ?? null,
      project_id: (row.project_id as string) ?? null,
      engine: isTaskEngine(row.engine) ? row.engine : "classic",
      source: row.source === "human" ? "human" : "agent",
      external_origin:
        row.external_origin && typeof row.external_origin === "object"
          ? (row.external_origin as { client_label: string })
          : null,
      read_activity_at: (row.read_activity_at as Date | null) ?? null,
      client_name: (row.client_name as string | null) ?? null,
      assigned_to: (row.assigned_to as string | null) ?? null,
      created_by_user:
        row.assigned_to && row.created_by
          ? {
              id: row.created_by as string,
              name: (row.creator_name as string | null) ?? null,
              avatar_url: (row.creator_avatar_url as string | null) ?? null,
            }
          : null,
      assignee: row.assignee_id
        ? {
            id: row.assignee_id as string,
            name: (row.assignee_name as string | null) ?? null,
            avatar_url: (row.assignee_avatar_url as string | null) ?? null,
          }
        : null,
      last_message: (row.last_message as string | null) ?? null,
      last_message_role: (row.last_message_role as string | null) ?? null,
      last_message_author_name: (row.last_message_author_name as string | null) ?? null,
      last_message_author_avatar_url: (row.last_message_author_avatar_url as string | null) ?? null,
      latest_run: row.lr_id
        ? {
            id: row.lr_id as string,
            status: row.lr_status as string,
            started_at: row.lr_started_at as Date | null,
            ended_at: row.lr_ended_at as Date | null,
            parent_run_id: (row.lr_parent_run_id as string) ?? null,
            revision_feedback: (row.lr_revision_feedback as string) ?? null,
          }
        : null,
      agent_session: row.agent_session_id
        ? {
            id: row.agent_session_id as string,
            status: row.agent_session_status as string,
            provider: row.agent_session_provider as string,
            updated_at: row.agent_session_updated_at as Date,
            last_message_at: (row.agent_session_last_message_at as Date) ?? null,
          }
        : null,
      artifact_run_id: (row.ar_id as string) ?? null,
      artifact_phase: (row.artifact_phase as string) ?? null,
      has_variations: row.has_variations === true,
      has_multi_page: row.has_multi_page === true,
      comment_run_id: (row.cr_id as string) ?? null,
      last_activity_at: row.last_activity_at as Date,
      content_at: (row.content_at as Date | null) ?? null,
      thumbnail_url: publicTaskPreviewUrl(
        (row.thumbnail_url as string) ?? null,
        (row.preview_captured_at as Date) ?? null,
      ),
      preview_captured_at: (row.preview_captured_at as Date) ?? null,
      preview_status: (row.preview_status as TaskWithLatestRun["preview_status"]) ?? null,
      preview_source: (row.preview_source as TaskWithLatestRun["preview_source"]) ?? null,
      preview_content_kinds: Array.isArray(row.preview_content_kinds)
        ? row.preview_content_kinds.filter((kind): kind is string => typeof kind === "string")
        : [],
      preview_source_content_hash: (row.preview_source_content_hash as string) ?? null,
      preview_checked_at: (row.preview_checked_at as Date) ?? null,
      last_good_thumbnail_url: publicTaskPreviewUrl(
        (row.last_good_thumbnail_url as string) ?? null,
        (row.preview_captured_at as Date) ?? null,
      ),
    }));
  }

  async function getById(id: string): Promise<TaskWithRuns | null> {
    const taskResult = await pool.query<
      TaskRow & {
        assigned_to: string | null;
        assignee_id: string | null;
        assignee_name: string | null;
        assignee_avatar_url: string | null;
        assignee_job_title: string | null;
        creator_avatar_url: string | null;
      }
    >(
      `SELECT tasks.id, tasks.title, tasks.status, tasks.hold_reason, tasks.created_at, tasks.updated_at,
              tasks.team_id, tasks.created_by, tasks.project_id, tasks.engine, tasks.source,
              creator.name AS creator_name,
              creator.avatar_url AS creator_avatar_url,
              tasks.assigned_to,
              assignee.id AS assignee_id, assignee.name AS assignee_name,
              assignee.avatar_url AS assignee_avatar_url, assignee.job_title AS assignee_job_title,
              COALESCE(
                (SELECT content FROM task_messages
                 WHERE task_id = tasks.id AND role = 'user' AND message_type = 'text'
                 ORDER BY created_at ASC LIMIT 1),
                (SELECT
                   CASE
                     WHEN jsonb_typeof(am.content) = 'object' THEN NULLIF(am.content->>'text', '')
                     WHEN jsonb_typeof(am.content) = 'string' THEN NULLIF(am.content #>> '{}', '')
                     ELSE NULL
                   END
                 FROM agent_messages am
                 JOIN agent_sessions s ON s.id = am.session_id
                 WHERE s.task_id = tasks.id
                   AND s.status != 'archived'
                   AND am.role = 'user'
                   AND am.message_type = 'message'
                 ORDER BY am.created_at ASC
                 LIMIT 1),
                ''
              ) AS brief,
              CASE
                WHEN external_origin_message.client_label IS NOT NULL
                  THEN jsonb_build_object('client_label', external_origin_message.client_label)
                ELSE NULL
              END AS external_origin
       FROM tasks
       LEFT JOIN users creator ON creator.id = tasks.created_by
       -- An assignee who has left the task's team no longer holds it (the list projection's rule).
       LEFT JOIN users assignee
         ON assignee.id = tasks.assigned_to
        AND ${teamMembershipSql("tasks.team_id", "tasks.assigned_to")}
       LEFT JOIN LATERAL (
         SELECT NULLIF(am.content->'author'->'via'->>'clientLabel', '') AS client_label
         FROM agent_messages am
         JOIN agent_sessions s ON s.id = am.session_id
         WHERE s.task_id = tasks.id
           AND am.role = 'user'
           AND am.message_type = 'message'
         ORDER BY am.created_at ASC, am.seq ASC
         LIMIT 1
       ) external_origin_message ON true
       WHERE tasks.id = $1`,
      [id],
    );

    const row = taskResult.rows[0];
    if (!row) return null;
    const {
      assignee_id: assigneeId,
      assignee_name: assigneeName,
      assignee_avatar_url: assigneeAvatarUrl,
      assignee_job_title: assigneeJobTitle,
      creator_avatar_url: creatorAvatarUrl,
      ...task
    } = row;

    const runsResult = await pool.query<{
      id: string;
      status: string;
      started_at: Date | null;
      ended_at: Date | null;
      parent_run_id: string | null;
    }>(
      `SELECT id, status, started_at, ended_at, parent_run_id
       FROM runs WHERE task_id = $1
       ORDER BY started_at ASC`,
      [id],
    );

    return {
      ...task,
      assigned_to: task.assigned_to ?? null,
      assignee: assigneeId
        ? { id: assigneeId, name: assigneeName, avatar_url: assigneeAvatarUrl, job_title: assigneeJobTitle }
        : null,
      created_by_user:
        task.assigned_to && task.created_by
          ? { id: task.created_by, name: task.creator_name, avatar_url: creatorAvatarUrl }
          : null,
      runs: runsResult.rows,
    };
  }

  async function update(id: string, patch: Partial<Pick<TaskRow, "title" | "status">>): Promise<TaskRow | null> {
    const sets: string[] = [];
    const params: unknown[] = [];
    let idx = 1;

    if (patch.title !== undefined) {
      sets.push(`title = $${idx++}`);
      params.push(patch.title);
      // A manual rename takes ownership of the title: lock it so the
      // fire-and-forget auto-title regeneration (title-updater.ts) stops
      // clobbering it on the next turn (§44). update() is the manual
      // PATCH /tasks/:id writer; auto-title has its own SQL and never
      // routes through here, so this only fires on user-driven renames.
      sets.push("title_locked = TRUE");
    }
    if (patch.status !== undefined) {
      sets.push(`status = $${idx++}`);
      params.push(patch.status);
    }

    if (sets.length === 0) return null;

    params.push(id);
    const ownsTransaction = pool instanceof pg.Pool;
    const client = ownsTransaction ? await pool.connect() : pool;
    try {
      if (ownsTransaction) await client.query("BEGIN");
      const result = await client.query<TaskRow>(
        `UPDATE tasks SET ${sets.join(", ")}
       WHERE id = $${idx}
       RETURNING id, title, status, hold_reason, created_at, updated_at, source,
                 NULL::jsonb AS external_origin,
                 COALESCE(
                   (SELECT content FROM task_messages
                    WHERE task_id = tasks.id AND role = 'user' AND message_type = 'text'
                    ORDER BY created_at ASC LIMIT 1),
                   ''
                 ) AS brief`,
        params,
      );

      if (result.rows[0])
        await syncLegacyTaskWorkItem(client, id, null, { stage: patch.status !== undefined, personStage: true });
      if (ownsTransaction) await client.query("COMMIT");
      return result.rows[0] ?? null;
    } catch (error) {
      if (ownsTransaction) await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      if (ownsTransaction) (client as pg.PoolClient).release();
    }
  }

  async function updateStatus(id: string, status: TaskStatus): Promise<void> {
    const ownsTransaction = pool instanceof pg.Pool;
    const client = ownsTransaction ? await pool.connect() : pool;
    try {
      if (ownsTransaction) await client.query("BEGIN");
      await client.query("UPDATE tasks SET status=$1 WHERE id=$2", [status, id]);
      await syncLegacyTaskWorkItem(client, id, null, { stage: true });
      if (ownsTransaction) await client.query("COMMIT");
    } catch (error) {
      if (ownsTransaction) await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      if (ownsTransaction) (client as pg.PoolClient).release();
    }
  }

  async function exists(id: string): Promise<boolean> {
    const result = await pool.query(`SELECT 1 FROM tasks WHERE id = $1`, [id]);
    return result.rows.length > 0;
  }

  async function getRunIds(taskId: string): Promise<string[]> {
    const result = await pool.query<{ id: string }>(`SELECT id FROM runs WHERE task_id = $1`, [taskId]);
    return result.rows.map((r) => r.id);
  }

  async function remove(id: string): Promise<boolean> {
    return deleteTaskAndPrimaryWorkItem(pool, id);
  }

  return { create, createForRequest, list, getById, update, updateStatus, exists, getRunIds, remove };
}

export type TaskStore = ReturnType<typeof createTaskStore>;
