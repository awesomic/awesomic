import { teamMembershipSql } from "@/projects/collaboration.ts";
import { ForbiddenError } from "@/shared/errors.ts";

/** null = not an external talent. `direct` is the most restrictive kind and wins when a person is both. */
export type ExternalTalentAccess = { direct: boolean } | null;

/**
 * The one definition of the Marketplace grant: the user holds a
 * `marketplace_assignment` collaborator row in the project AND is the primary
 * talent of a Human task in it. It needs a live assignment, so a row a revoke
 * missed can never leave access behind.
 */
export function externalTalentGrantSql(projectIdSql: string, userIdSql: string): string {
  // Read from the talent's own Human tasks, each placed by its primary key: joining
  // `tasks` on the project instead hashes every chat of a big project on each check.
  return `EXISTS (
    SELECT 1
      FROM project_collaborators mpc
     WHERE mpc.project_id = ${projectIdSql}
       AND mpc.user_id = ${userIdSql}
       AND mpc.source = 'marketplace_assignment'
       AND EXISTS (
         SELECT 1
           FROM marketplace_tasks mmt
          WHERE mmt.primary_talent_user_id = mpc.user_id
            AND (SELECT mht.project_id FROM tasks mht WHERE mht.id = mmt.task_id) = mpc.project_id
       )
  )`;
}

/**
 * The person reaches the project only through the Marketplace grant (a Human task's
 * primary talent): logins other members share with the project never reach them.
 */
export function externalTalentOnlySql(projectIdSql: string, userIdSql: string): string {
  return `(
    NOT ${teamMembershipSql(`(SELECT grant_project.team_id FROM projects grant_project WHERE grant_project.id = ${projectIdSql})`, userIdSql)}
    AND ${externalTalentGrantSql(projectIdSql, userIdSql)}
  )`;
}

/**
 * Which chats of a project a talent who reaches it only through the Marketplace
 * grant may see: their task's Human task chat and the chats tied to that task
 * (`tasks.marketplace_task_id`, set by migration 382's trigger). True for every
 * other viewer and every chat outside a project. It only narrows, never grants:
 * every chat list ANDs it, and `authorizeTaskAccess` applies it per chat.
 * Admin callers skip it.
 */
export function externalTalentChatScopeSql(taskSql: string, userIdSql: string): string {
  // Each set reads only the viewer's own rows and none refers to the chat, so it is an
  // ARRAY(...) the statement computes once (an InitPlan) and every chat compares against.
  // A per-chat subquery here cost a lookup per chat; an IN (subquery) became a hashed
  // SubPlan that the planner charges again on every outer row of a nested loop (an
  // ordinary member's Files list and followed chats). Every array holds NOT NULL values:
  // `<> ALL` of an empty array is true and `= ANY` of one is false, as NOT IN / IN were.
  return `(
    ${taskSql}.project_id IS NULL
    OR ${taskSql}.project_id <> ALL (ARRAY(
      SELECT scope_grant.project_id
        FROM project_collaborators scope_grant
       WHERE scope_grant.user_id = ${userIdSql}
         AND scope_grant.source = 'marketplace_assignment'
         AND NOT EXISTS (
           SELECT 1
             FROM projects scope_project
             JOIN memberships scope_member ON scope_member.team_id = scope_project.team_id
            WHERE scope_project.id = scope_grant.project_id
              AND scope_member.user_id = ${userIdSql}
         )
    ))
    OR ${taskSql}.id = ANY (ARRAY(
      SELECT smt.task_id FROM marketplace_tasks smt WHERE smt.primary_talent_user_id = ${userIdSql}
    ))
    OR (
      ${taskSql}.marketplace_task_id IS NOT NULL
      AND ROW(${taskSql}.project_id, ${taskSql}.marketplace_task_id) = ANY (ARRAY(
        SELECT ROW(sht.project_id, smt.marketplace_task_id)
          FROM marketplace_tasks smt
          JOIN tasks sht ON sht.id = smt.task_id
         WHERE smt.primary_talent_user_id = ${userIdSql}
           AND sht.project_id IS NOT NULL
      ))
    )
  )`;
}

/**
 * Someone other than its talent writes in a chat a Marketplace talent started in a client
 * project. That chat is filed under the talent's team (migration 382), so the team-scoped
 * resources a chat reaches through `tasks.team_id` (apps, credentials, always-on skills) are
 * withheld from such a turn: the client never reaches the talent's team through it.
 */
export function externalTalentChatOtherAuthorSql(taskIdSql: string, authorSql: string): string {
  return `EXISTS (
    SELECT 1
      FROM tasks talent_chat
     WHERE talent_chat.id = ${taskIdSql}
       AND ${externalTalentChatSql("talent_chat")}
       AND talent_chat.created_by::text IS DISTINCT FROM (${authorSql})::text
  )`;
}

/**
 * The chat is one a Marketplace talent started in a client project: tied to the task
 * (migration 382's trigger) and filed under the talent's team, not the project's.
 */
export function externalTalentChatSql(taskSql: string): string {
  return `(${taskSql}.marketplace_task_id IS NOT NULL
    AND ${taskSql}.team_id IS DISTINCT FROM (
      SELECT talent_project.team_id FROM projects talent_project WHERE talent_project.id = ${taskSql}.project_id
    ))`;
}

/**
 * The chat was started by a Marketplace talent who is not a member of the project's team, whichever
 * team it is filed under: a talent with no team of their own keeps the chat on the client's team
 * (migration 382's trigger), and it is still theirs.
 */
export function externalTalentAuthoredChatSql(taskSql: string): string {
  return `(${taskSql}.marketplace_task_id IS NOT NULL
    AND NOT EXISTS (
      SELECT 1
        FROM projects author_project
        JOIN memberships author_member ON author_member.team_id = author_project.team_id
       WHERE author_project.id = ${taskSql}.project_id
         AND author_member.user_id = ${taskSql}.created_by
    ))`;
}

/** Why a talent on the Marketplace grant cannot delete: they see, edit and publish the client's files, never delete them. */
export const MARKETPLACE_TALENT_DELETE_REFUSAL = "A Marketplace talent can't delete the client's files";

/** Refuses a file or folder delete by a viewer who reaches the project only through the Marketplace grant. */
export function refuseExternalTalentDelete(access: { externalTalent: ExternalTalentAccess }): void {
  if (access.externalTalent !== null) throw new ForbiddenError(MARKETPLACE_TALENT_DELETE_REFUSAL);
}
