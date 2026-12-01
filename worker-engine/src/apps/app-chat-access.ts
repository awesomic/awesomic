import { resolveTurnPayerTeamId } from "@/billing/turn-payer-team.ts";
import type { PgPool } from "@/db/pool.ts";
import { viewerScopeSql } from "@/projects/viewer-scope.ts";
import { createLogger, type Logger } from "@/shared/logger.ts";
import { findVerifiedApp } from "./app-catalog-overlay.ts";
import { agentAppStatus } from "./app-next-step.ts";
import type { ConnectionStatus, ConnectKind, Trust } from "./app-wire.ts";
import { resolveAppTurnAuthorDetail } from "./turn-author.ts";

const moduleLog = createLogger("app-chat-access");

/**
 * Who may use whose apps in which chat. A person's apps reach an agent only in
 * turns that person authored and only while they have at least one active,
 * enabled connection. In a project more than one person can open, the agent
 * still only receives the apps belonging to the person who authored the turn.
 */

/** A connection an agent may act through this turn. */
export interface ActiveAppConnection {
  id: string;
  toolkit: string;
  name: string;
  connectKind: ConnectKind;
  trust: Trust;
  /** Composio connected account; null only for a no-sign-in app. */
  externalAccountId: string | null;
  accountLabel: string | null;
}

export interface AppsTurnAccess {
  authorId: string;
  projectId: string | null;
  /**
   * The team whose budget pays: the team the turn was admitted against, else the
   * author's paying team for the chat (`turnPayerTeamIdSql`, usually the chat's team), or null for the author's
   * personal balance. Calls are both checked and billed against exactly this
   * (a `connector_usage` row carries it as `team_id`), never the author's own
   * team when the chat has none.
   */
  teamId: string | null;
  connections: ActiveAppConnection[];
  /** More than one person can open this chat, so what the agent says is read by others too. */
  sharedChat: boolean;
}

/**
 * The account label (usually the owner's email) as the agent may see it: only
 * in a chat nobody else can open. In a shared chat the agent could repeat it to
 * every member, so it gets no label; the app's name is enough to act.
 */
export function accountLabelForAgent(access: Pick<AppsTurnAccess, "sharedChat">, label: string | null): string | null {
  return access.sharedChat ? null : label;
}

/** The person's connections agents may use right now: active, enabled, signed in. */
export async function listActiveAppConnections(pool: PgPool, userId: string): Promise<ActiveAppConnection[]> {
  const result = await pool.query<{
    id: string;
    toolkit: string;
    name: string;
    connect_kind: ConnectKind;
    external_account_id: string | null;
    account_label: string | null;
  }>(
    `SELECT c.id, c.toolkit, catalog.name, catalog.connect_kind, c.external_account_id, c.account_label
       FROM user_app_connections c JOIN app_catalog catalog ON catalog.toolkit = c.toolkit
      WHERE c.user_id = $1 AND c.status = 'active' AND c.enabled
        AND (c.external_account_id IS NOT NULL OR catalog.connect_kind = 'none')
      ORDER BY catalog.name`,
    [userId],
  );
  return result.rows.map((row) => ({
    id: row.id,
    toolkit: row.toolkit,
    name: row.name,
    connectKind: row.connect_kind,
    trust: findVerifiedApp(row.toolkit) ? "verified" : "beta",
    externalAccountId: row.external_account_id,
    accountLabel: row.account_label,
  }));
}

/**
 * The person's sign-ins agents cannot use right now — paused, or expired — so
 * the turn can tell the agent the one step that brings each back. The unique
 * live-row index keeps at most one per app.
 */
export async function listStoppedAppConnections(
  pool: PgPool,
  userId: string,
): Promise<Array<{ toolkit: string; name: string; status: "paused" | "needs_reconnect" }>> {
  const result = await pool.query<{ toolkit: string; name: string; status: ConnectionStatus; enabled: boolean }>(
    `SELECT c.toolkit, catalog.name, c.status, c.enabled
       FROM user_app_connections c JOIN app_catalog catalog ON catalog.toolkit = c.toolkit
      WHERE c.user_id = $1 AND ((c.status = 'active' AND NOT c.enabled) OR c.status = 'expired')
      ORDER BY catalog.name`,
    [userId],
  );
  return result.rows.map((row) => ({
    toolkit: row.toolkit,
    name: row.name,
    status: agentAppStatus(row) === "paused" ? "paused" : "needs_reconnect",
  }));
}

export interface ChatScopeRow {
  task_id: string;
  project_id: string | null;
  team_id: string | null;
}

/** The chat's task, project and team. */
export async function resolveChatScope(pool: PgPool, sessionId: string): Promise<ChatScopeRow | null> {
  const result = await pool.query<ChatScopeRow>(
    `SELECT t.id AS task_id, t.project_id, t.team_id
       FROM agent_sessions s JOIN tasks t ON t.id = s.task_id
      WHERE s.id = $1`,
    [sessionId],
  );
  return result.rows[0] ?? null;
}

/**
 * Who can open this chat's project: its creator, direct collaborators, its
 * team's owners and admins, and — for a team-visible project — every member
 * of that team (the access model of `projects/collaboration.ts`), each
 * member as their team group allows: a group that sees only its own work gets
 * nothing from team visibility, one that sees everything also sees private
 * projects. A chat outside any project is the team inbox: its creator, the
 * owners and admins, and every member whose group does not see only its own.
 * Disabled accounts do not count.
 */
export async function listChatAudience(pool: PgPool, scope: ChatScopeRow): Promise<string[]> {
  const result = scope.project_id
    ? await pool.query<{ user_id: string }>(
        `SELECT DISTINCT x.user_id::text FROM (
           SELECT p.created_by AS user_id FROM projects p WHERE p.id = $1
           UNION SELECT pc.user_id FROM project_collaborators pc WHERE pc.project_id = $1
           UNION SELECT m.user_id
                   FROM projects p
                   JOIN memberships m ON m.team_id = p.team_id
                   JOIN users mu ON mu.id = m.user_id AND mu.team_id = m.team_id
                  WHERE p.id = $1
                    AND (m.role IN ('owner', 'admin')
                         OR (p.visibility = 'team' AND ${viewerScopeSql("m.team_id", "m.user_id")} <> 'own')
                         OR ${viewerScopeSql("m.team_id", "m.user_id")} = 'all')
         ) x JOIN users u ON u.id = x.user_id AND u.disabled = FALSE`,
        [scope.project_id],
      )
    : await pool.query<{ user_id: string }>(
        `SELECT DISTINCT m.user_id::text
           FROM memberships m JOIN users u ON u.id = m.user_id AND u.disabled = FALSE
          WHERE m.team_id = $1
            AND (m.role IN ('owner', 'admin')
                 OR ${viewerScopeSql("m.team_id", "m.user_id")} <> 'own'
                 OR m.user_id = (SELECT inbox_task.created_by FROM tasks inbox_task WHERE inbox_task.id = $2))`,
        [scope.team_id, scope.task_id],
      );
  return result.rows.map((row) => row.user_id);
}

/** More than one person can open the chat, counting the turn's resolved author. */
export async function isSharedChat(
  pool: PgPool,
  scope: ChatScopeRow | null,
  authorId: string | null,
  log: Pick<Logger, "warn"> = moduleLog,
): Promise<boolean> {
  if (!scope || !authorId) return true;
  try {
    return new Set([...(await listChatAudience(pool, scope)), authorId]).size > 1;
  } catch (error) {
    // Audience resolution is security-critical: an unknown audience is shared.
    log.warn("chat audience unavailable; treating chat as shared", {
      error: error instanceof Error ? error.name : typeof error,
    });
    return true;
  }
}

export interface TurnAudience {
  /** More than one person can open the chat; unknown counts as shared. */
  sharedChat: boolean;
  /**
   * Whose personal Agent Tools this turn may mount: `resolveAppTurnAuthorDetail`
   * (a chat message's server-written author, a scheduled fire's owner unless
   * someone else edited it, otherwise nobody — never the task creator).
   */
  authorId: string | null;
  /** The author's display name in a shared chat, for marking their personal connections; null otherwise. */
  ownerName: string | null;
}

const NOBODY_SHARED: TurnAudience = { sharedChat: true, authorId: null, ownerName: null };

/**
 * The turn's audience verdict and author, resolved once per turn and fail-closed.
 * In a shared chat the author's own personal credentials still reach the turn,
 * and every call that can use one is marked (`agent/personal-connection-use.ts`)
 * under their name.
 */
export async function resolveTurnAudience(
  pool: PgPool,
  turn: { sessionId: string; messageId: string; serverOriginated?: boolean },
  log: Pick<Logger, "warn">,
): Promise<TurnAudience> {
  let audience: TurnAudience;
  try {
    const scope = await resolveChatScope(pool, turn.sessionId);
    const { authorId } = await resolveAppTurnAuthorDetail(pool, turn);
    audience = { sharedChat: await isSharedChat(pool, scope, authorId, log), authorId, ownerName: null };
  } catch (error) {
    log.warn("chat audience unavailable; treating chat as shared", {
      error: error instanceof Error ? error.name : typeof error,
    });
    return NOBODY_SHARED;
  }
  if (!audience.sharedChat || !audience.authorId) return audience;
  try {
    const person = await pool.query<{ name: string | null }>(`SELECT name FROM users WHERE id = $1`, [
      audience.authorId,
    ]);
    return { ...audience, ownerName: person.rows[0]?.name?.trim() || null };
  } catch (error) {
    // Only the name is missing: the marks fall back to "the sender".
    log.warn("turn author name unavailable", { error: error instanceof Error ? error.name : typeof error });
    return audience;
  }
}

/** Why the author's apps are off for a turn: a schedule someone else edited. */
export type AppsOffReason = "schedule_editor";

export interface AppsTurnState {
  /** What this turn may use; null = no apps. */
  access: AppsTurnAccess | null;
  /** The author's apps held back this turn and why, so the agent can say so; null when there are none. */
  off: { reason: AppsOffReason; apps: ActiveAppConnection[] } | null;
  /** The person this turn's apps belong to, even when none is usable; null when the turn has nobody. */
  authorId: string | null;
}

const NO_APPS: AppsTurnState = { access: null, off: null, authorId: null };

/**
 * The one predicate for "may this turn use the author's apps" — the worker
 * asks it to decide whether to mount the `apps` server and write its prompt
 * line, and the apps service asks it again on every call (a connection paused
 * or disconnected mid-turn takes effect at once).
 */
export async function resolveAppsTurnState(
  pool: PgPool,
  turn: { sessionId: string; messageId: string; serverOriginated?: boolean },
): Promise<AppsTurnState> {
  const { authorId, appsWithheldFrom } = await resolveAppTurnAuthorDetail(pool, turn);
  if (!authorId) {
    if (!appsWithheldFrom) return NO_APPS;
    const withheld = await listActiveAppConnections(pool, appsWithheldFrom);
    return withheld.length > 0
      ? { access: null, off: { reason: "schedule_editor", apps: withheld }, authorId: null }
      : NO_APPS;
  }
  const connections = await listActiveAppConnections(pool, authorId);
  if (connections.length === 0) return { ...NO_APPS, authorId };
  const scope = await resolveChatScope(pool, turn.sessionId);
  if (!scope) return { ...NO_APPS, authorId };
  // The author counts even when outside the audience (a removed collaborator).
  const sharedChat = await isSharedChat(pool, scope, authorId);
  return {
    access: {
      authorId,
      projectId: scope.project_id,
      teamId: await resolveTurnPayerTeamId(
        pool,
        { taskId: scope.task_id, teamId: scope.team_id },
        authorId,
        turn.messageId,
      ),
      connections,
      sharedChat,
    },
    off: null,
    authorId,
  };
}

/** `resolveAppsTurnState`, reduced to what the turn may use. Null = no apps. */
export async function resolveAppsTurnAccess(
  pool: PgPool,
  turn: { sessionId: string; messageId: string; serverOriginated?: boolean },
): Promise<AppsTurnAccess | null> {
  return (await resolveAppsTurnState(pool, turn)).access;
}
