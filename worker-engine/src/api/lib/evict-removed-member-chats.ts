import {
  type BrowserCleanupService,
  browserProjectsInTeam,
  removeMemberBrowserData,
} from "@/browser-store/member-cleanup.ts";
import type { PgPool } from "@/db/pool.ts";
import { openProjectDriveForPreview } from "@/project-files/drive-write-through.ts";
import { hostEvictChatSessions, hostStopProjectAppLane } from "@/runtime/host-chat-end.ts";
import { chatSandboxName } from "@/sandbox/chat-sandbox-name.ts";
import type { ProjectDriveLease } from "@/sandbox/project-drive-access.ts";
import { clearProjectPreviewState } from "@/sandbox/project-preview-relaunch.ts";
import { chatEvictionVmNames } from "@/sandbox/project-vm-name.ts";
import { evictVercelChatSessions, stopVercelProjectAppLane } from "@/sandbox/vercel-chat-evict.ts";
import { WorkerError } from "@/shared/errors.ts";
import { createLogger } from "@/shared/logger.ts";
import { AGENT_SESSION_COMPACTING_STATUS, type AgentSessionStatus } from "@/shared/types/events.ts";

const log = createLogger("evict-removed-member-chats");

export type EvictChatSessions = (input: {
  taskId: string;
  projectId: string | null;
  sandboxName: string;
  sessionIds: readonly string[];
}) => Promise<unknown>;

export type StopProjectPreview = (projectId: string) => Promise<unknown>;

/** Kills the given sessions' Linux users on this machine (host chats); a no-op without the host lane. */
export type EvictHostChatSessions = (sessionIds: readonly string[]) => Promise<void>;

/**
 * Stop the project's preview on member removal. A running project VM kills its
 * app lane and forgets the record in one root command. A sleeping one runs
 * nothing, but its `.studio/preview` record would start the preview again on
 * the next turn's wake, so the Drive is opened (waking the VM; a Files-write
 * open never relaunches the preview) and the record is cleared. A project not
 * on a project VM has no record. Any failure throws, so the removal is retried.
 */
export async function stopProjectPreviewForRemoval(
  projectId: string,
  deps: {
    stopHostAppLane?: (projectId: string) => Promise<void>;
    stopAppLane?: (projectId: string) => Promise<string>;
    openDrive?: (projectId: string) => Promise<ProjectDriveLease | null>;
    clearRecord?: (lease: ProjectDriveLease) => Promise<void>;
  } = {},
): Promise<void> {
  // A host preview (this machine's app user) stops here; a project VM's below.
  await (deps.stopHostAppLane ?? hostStopProjectAppLane)(projectId);
  const stopped = await (deps.stopAppLane ?? stopVercelProjectAppLane)(projectId);
  if (stopped !== "not_running") return;
  const lease = await (deps.openDrive ?? openProjectDriveForPreview)(projectId);
  if (!lease) return;
  try {
    await (deps.clearRecord ?? clearProjectPreviewState)(lease);
  } finally {
    await lease.release();
  }
}

/** A member's chats could not all be stopped; the owner retries the removal. */
export class MemberChatEvictionError extends WorkerError {
  constructor(message = "Could not stop all of this member's running chats. Try the removal again.") {
    super(message, "MEMBER_CHAT_EVICTION_FAILED", 503);
    this.name = "MemberChatEvictionError";
  }
}

/** After-commit adapter supplied by the chat user-event fanout. */
export type NotifyRemovedChatMember = (event: { chat_id: string; user_id: string; op: "remove" }) => Promise<void>;

export async function notifyRemovedGroupMemberships(
  chatIds: readonly string[],
  userId: string,
  notify?: NotifyRemovedChatMember,
): Promise<void> {
  if (!notify) return;
  for (const chatId of chatIds) {
    try {
      await notify({ chat_id: chatId, user_id: userId, op: "remove" });
    } catch (error) {
      // Membership is committed; a hint failure must not prevent eviction.
      log.warn("removed group member notification failed", { chat_id: chatId, error: String(error) });
    }
  }
}

/**
 * End a removed team member's group memberships inside the team-removal transaction.
 * Keep DM rows intact so their history remains readable after disconnection.
 * The task_members trigger writes one left line for each active membership.
 */
export async function leaveRemovedMemberGroups(
  client: Pick<PgPool, "query">,
  input: { userId: string; teamId: string },
): Promise<string[]> {
  // A group belongs to its team; losing one project's access keeps the member in its groups.
  const result = await client.query<{ task_id: string }>(
    `UPDATE task_members m SET left_at = NOW()
       FROM tasks t
      WHERE t.id = m.task_id AND t.kind = 'group_chat'
        AND m.user_id = $1 AND m.left_at IS NULL AND t.team_id = $2
      RETURNING m.task_id`,
    [input.userId, input.teamId],
  );
  return result.rows.map((row) => row.task_id);
}

/** The chats a user created in a project: `$1` project id, `$2` user id. */
const MEMBER_CHATS_IN_PROJECT = `FROM tasks t
       JOIN agent_sessions s ON s.task_id = t.id
      WHERE t.project_id = $1 AND t.created_by = $2`;

/**
 * Whether the user has any chat in the project. Removing someone who is no
 * longer a member asks this first: with no chats there is nothing to finish,
 * so the removal answers not found without touching the project computer.
 */
export async function hasMemberChats(pool: PgPool, input: { projectId: string; userId: string }): Promise<boolean> {
  const found = await pool.query(`SELECT 1 ${MEMBER_CHATS_IN_PROJECT} LIMIT 1`, [input.projectId, input.userId]);
  return found.rows.length > 0;
}

type MemberChatRow = { task_id: string; sandbox_name: string | null; session_ids: string[] };

/**
 * Evicts every listed chat on each VM it may run on: its recorded chat VM, and
 * the project's shared VM for a project chat. Every VM is tried; returns
 * whether any eviction failed, so the caller fails the removal for a retry.
 */
async function evictChats(
  chats: readonly MemberChatRow[],
  projectId: string | null,
  evict: EvictChatSessions,
): Promise<boolean> {
  let failed = false;
  for (const chat of chats) {
    const sandboxNames = chatEvictionVmNames({
      taskId: chat.task_id,
      projectId,
      projectMode: projectId !== null,
      storedSandboxName: chat.sandbox_name,
    });
    // A projectless chat runs on its own `chat-<taskId>` VM; its name is recorded
    // on first use, so derive it when unrecorded. The eviction also revokes the
    // sessions' sandbox tokens, which must happen even if no VM ever started.
    if (projectId === null && sandboxNames.length === 0) sandboxNames.push(chatSandboxName(chat.task_id));
    for (const sandboxName of sandboxNames) {
      try {
        await evict({ taskId: chat.task_id, projectId, sandboxName, sessionIds: chat.session_ids });
      } catch (error) {
        failed = true;
        // Before the delete the member keeps access; on the last sweep it is already gone.
        log.warn("member chat eviction failed; retry the removal", {
          task_id: chat.task_id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  return failed;
}

/**
 * Stop every chat a member created in the project before the member is
 * removed: kill its processes and remove its personal auth on that chat's VMs
 * — its own recorded chat VM and the project's shared VM, whose name is
 * derived from the project, never stored per chat. Other members' chats keep
 * running. Every VM is tried; if any eviction fails this throws
 * `MemberChatEvictionError`, so the caller keeps the membership and the owner
 * can retry instead of a removed member's chat running on unnoticed. A VM that
 * is not running has nothing to kill and counts as evicted.
 *
 * The project's preview is stopped too, whoever started it: it runs project
 * code the member may have written, outside any chat this loop can name.
 *
 * Their in-app browser in the project goes as well: it is stopped, the logins
 * they shared with the project stop signing the others in, and their saved
 * session and history there are deleted (`removeMemberBrowserData`). `browser`
 * is null where this worker runs no browser service; the saved rows still go.
 */
export async function evictRemovedMemberChats(
  pool: PgPool,
  input: { projectId: string; userId: string },
  evict: EvictChatSessions = evictVercelChatSessions,
  stopPreview: StopProjectPreview = stopProjectPreviewForRemoval,
  browser: BrowserCleanupService | null = null,
  evictHost: EvictHostChatSessions = hostEvictChatSessions,
): Promise<number> {
  const chats = await pool.query<MemberChatRow>(
    `SELECT t.id AS task_id, t.sandbox_name, array_agg(s.id ORDER BY s.created_at, s.id) AS session_ids
       ${MEMBER_CHATS_IN_PROJECT}
      GROUP BY t.id, t.sandbox_name`,
    [input.projectId, input.userId],
  );
  let failed = await evictChats(chats.rows, input.projectId, evict);
  try {
    // Chats that ran on this machine: kill their Linux users' processes.
    await evictHost(chats.rows.flatMap((chat) => chat.session_ids));
  } catch (error) {
    failed = true;
    log.warn("host member chat eviction failed; retry the removal", {
      project_id: input.projectId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  try {
    await stopPreview(input.projectId);
  } catch (error) {
    failed = true;
    log.warn("project preview stop on member removal failed; retry the removal", {
      project_id: input.projectId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  if (await removeBrowserDataFailed(pool, browser, input)) failed = true;
  if (failed) throw new MemberChatEvictionError();
  return chats.rows.length;
}

/** Removes the member's browser data in one project; returns whether it failed (logged), so the removal is retried. */
async function removeBrowserDataFailed(
  pool: PgPool,
  browser: BrowserCleanupService | null,
  input: { projectId: string; userId: string },
): Promise<boolean> {
  try {
    await removeMemberBrowserData(pool, browser, input);
    return false;
  } catch (error) {
    log.warn("browser cleanup on member removal failed; retry the removal", {
      project_id: input.projectId,
      error: error instanceof Error ? error.name : typeof error,
    });
    return true;
  }
}

/**
 * Session states with a turn in flight: the only chats a team removal has to
 * stop, because no new turn can start once the membership is gone. A status
 * not named here is not live, so a new one is left alone until listed.
 */
const LIVE_SESSION_STATUSES = [
  "queued",
  "running",
  AGENT_SESSION_COMPACTING_STATUS,
] as const satisfies readonly AgentSessionStatus[];

/**
 * The user's chats with a live session in the team — in its projects or its
 * inbox (no project, billed to the team): `$1` team id, `$2` user id, `$3` statuses.
 */
const LIVE_MEMBER_CHATS_IN_TEAM = `FROM tasks t
       LEFT JOIN projects p ON p.id = t.project_id
       JOIN agent_sessions s ON s.task_id = t.id AND s.status = ANY($3::text[])
      WHERE t.created_by = $2
        AND (p.team_id = $1 OR (t.project_id IS NULL AND t.team_id = $1))`;

/**
 * Whether the user still has a live chat in the team. Removing someone who is
 * no longer a member asks this: a removal whose sweep could not stop a chat is
 * finished on retry, and with nothing live there is nothing to finish.
 */
export async function hasLiveTeamMemberChats(
  pool: PgPool,
  input: { teamId: string; userId: string },
): Promise<boolean> {
  const found = await pool.query(`SELECT 1 ${LIVE_MEMBER_CHATS_IN_TEAM} LIMIT 1`, [
    input.teamId,
    input.userId,
    LIVE_SESSION_STATUSES,
  ]);
  return found.rows.length > 0;
}

/** Team projects holding any chat the user created: `$1` team id, `$2` user id. */
const MEMBER_CHAT_PROJECTS_IN_TEAM = `FROM tasks t
       JOIN projects p ON p.id = t.project_id
      WHERE p.team_id = $1 AND t.created_by = $2`;

/**
 * Whether the user has any chat in the team's projects. A retried removal of
 * someone no longer in the team asks this together with
 * {@link hasLiveTeamMemberChats}: the first sweep may have stopped their chats
 * but not a project's preview, which the retry stops.
 */
export async function hasTeamMemberProjectChats(
  pool: PgPool,
  input: { teamId: string; userId: string },
): Promise<boolean> {
  const found = await pool.query(`SELECT 1 ${MEMBER_CHAT_PROJECTS_IN_TEAM} LIMIT 1`, [input.teamId, input.userId]);
  return found.rows.length > 0;
}

/**
 * Which project previews a team-removal sweep stops. The first sweep stops the
 * previews of projects where the member has a live chat — those VMs are awake.
 * A retry (after the first answered 503) stops every project preview the member
 * has a chat in, because by then their chats may no longer be live; a retry is
 * rare and explicit, so waking those VMs is acceptable there.
 */
export const TEAM_REMOVAL_PREVIEW_SCOPES = {
  LiveChatProjects: "live_chat_projects",
  AllChatProjects: "all_chat_projects",
} as const;
export type TeamRemovalPreviewScope = (typeof TEAM_REMOVAL_PREVIEW_SCOPES)[keyof typeof TEAM_REMOVAL_PREVIEW_SCOPES];

export interface TeamMemberEvictionResult {
  stopped: number;
  /** Chats whose eviction failed; logged, and finished by retrying the removal. */
  failedTaskIds: string[];
  /** Projects whose preview could not be stopped; logged, and stopped by retrying. */
  failedPreviewProjectIds: string[];
}

/**
 * Stops a removed member's live chats in the team, once, after the membership
 * is gone: each chat on its own VM and, for a project chat, the project's
 * shared VM, plus project previews per `previewScope`. Idle chats are skipped
 * — nothing runs there and no new turn can start. A failure on one chat or
 * preview never blocks the rest or the removal; it is logged and returned so
 * the owner is told to retry. Their in-app browser data in every team project
 * is removed the same way as for a project removal.
 */
export async function evictRemovedTeamMemberChats(
  pool: PgPool,
  input: { teamId: string; userId: string },
  evict: EvictChatSessions = evictVercelChatSessions,
  stopPreview: StopProjectPreview = stopProjectPreviewForRemoval,
  previewScope: TeamRemovalPreviewScope = TEAM_REMOVAL_PREVIEW_SCOPES.LiveChatProjects,
  browser: BrowserCleanupService | null = null,
  evictHost: EvictHostChatSessions = hostEvictChatSessions,
): Promise<TeamMemberEvictionResult> {
  const chats = await pool.query<MemberChatRow & { project_id: string | null }>(
    `SELECT t.id AS task_id, t.project_id, t.sandbox_name,
            array_agg(s.id ORDER BY s.created_at, s.id) AS session_ids
       ${LIVE_MEMBER_CHATS_IN_TEAM}
      GROUP BY t.id, t.project_id, t.sandbox_name
      ORDER BY t.id`,
    [input.teamId, input.userId, LIVE_SESSION_STATUSES],
  );
  const failedTaskIds: string[] = [];
  for (const chat of chats.rows) {
    let failed = await evictChats([chat], chat.project_id, evict);
    try {
      // A chat that ran on this machine: kill its Linux users' processes.
      await evictHost(chat.session_ids);
    } catch (error) {
      failed = true;
      log.warn("host team member chat eviction failed; retry the removal", {
        task_id: chat.task_id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (failed) failedTaskIds.push(chat.task_id);
  }
  const projectIds =
    previewScope === TEAM_REMOVAL_PREVIEW_SCOPES.AllChatProjects
      ? (
          await pool.query<{ project_id: string }>(
            `SELECT DISTINCT t.project_id ${MEMBER_CHAT_PROJECTS_IN_TEAM} ORDER BY t.project_id`,
            [input.teamId, input.userId],
          )
        ).rows.map((row) => row.project_id)
      : [...new Set(chats.rows.flatMap((chat) => (chat.project_id ? [chat.project_id] : [])))];
  const failedPreviewProjectIds: string[] = [];
  for (const projectId of projectIds) {
    try {
      await stopPreview(projectId);
    } catch (error) {
      failedPreviewProjectIds.push(projectId);
      log.warn("project preview stop on team member removal failed; retry the removal", {
        project_id: projectId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  // A failure here is logged by the helper; the membership is already gone, so
  // the person cannot open these browsers, and their rows cascade with their account.
  for (const projectId of await browserProjectsInTeam(pool, input)) {
    await removeBrowserDataFailed(pool, browser, { projectId, userId: input.userId });
  }
  if (failedTaskIds.length > 0) {
    log.warn("team member removal could not stop every live chat; retry the removal", {
      team_id: input.teamId,
      user_id: input.userId,
      task_ids: failedTaskIds,
    });
  }
  return { stopped: chats.rows.length - failedTaskIds.length, failedTaskIds, failedPreviewProjectIds };
}
