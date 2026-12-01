import type { PgPool } from "@/db/pool.ts";

type Queryable = Pick<PgPool, "query">;

export interface DeletionProject {
  id: string;
  name: string;
  team_id: string;
  visibility: "private" | "team";
  survivor_paths: string[];
}

export interface AccountDeletionInventory {
  user_id: string;
  deleted_project_ids: string[];
  retained_project_ids: string[];
  deleted_forever: {
    projects: Array<{ id: string; name: string }>;
    private_chat_count: number;
    file_count: number;
    artifact_count: number;
    video_count: number;
    video_asset_count: number;
    video_comment_count: number;
    video_job_count: number;
    published_copy_count: number;
    comment_count: number;
    showcase_count: number;
  };
  stays_with_your_team: {
    projects: Array<{ id: string; name: string }>;
  };
  classification_inputs: DeletionProject[];
  ownership_conflicts: Array<{ team_id: string; team_name: string }>;
}

/**
 * Team-scoped content survives when another verified, active teammate remains.
 * Keep this predicate shared by project, video, comment, and storage cleanup so
 * optional agent-task bindings cannot change the ownership decision.
 */
export function survivingTeamMemberSql(teamColumn: string, userParam = "$1"): string {
  return `EXISTS (
    SELECT 1
      FROM memberships m
      JOIN users u ON u.id = m.user_id
     WHERE m.team_id = ${teamColumn}
       AND m.user_id <> ${userParam}
       AND u.email_verified = TRUE
       AND u.disabled = FALSE
  )`;
}

/**
 * Tasks disappear with deleted projects and deleted Video Studio projects.
 * Creator-owned projectless tasks survive only when they are bound to a video
 * that remains available to the team.
 */
export function deletableAccountTaskSql(
  task: string,
  project: string,
  userParam = "$1",
  deletedProjectsParam = "$2",
): string {
  const deletableBoundVideo = `EXISTS (
    SELECT 1
      FROM video_project_agent_tasks binding
      JOIN video_projects bound_video ON bound_video.id = binding.video_project_id
     WHERE binding.task_id = ${task}.id
       AND bound_video.created_by = ${userParam}
       AND NOT ${survivingTeamMemberSql("bound_video.team_id", userParam)}
  )`;
  return `(
    ${task}.project_id = ANY(${deletedProjectsParam}::uuid[])
    OR ${deletableBoundVideo}
    OR (${task}.created_by = ${userParam} AND (
      ${project}.kind = 'inbox'
      OR (${task}.project_id IS NULL AND NOT EXISTS (
        SELECT 1
          FROM video_project_agent_tasks binding
          JOIN video_projects bound_video ON bound_video.id = binding.video_project_id
         WHERE binding.task_id = ${task}.id
           AND (bound_video.created_by IS DISTINCT FROM ${userParam}
                OR ${survivingTeamMemberSql("bound_video.team_id", userParam)})
      ))
    ))
  )`;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export async function inventoryFingerprint(inventory: AccountDeletionInventory): Promise<string> {
  const bytes = new TextEncoder().encode(stableJson(inventory));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function computeAccountDeletionInventory(
  db: Queryable,
  userId: string,
): Promise<AccountDeletionInventory> {
  const projects = await db.query<{
    id: string;
    name: string;
    team_id: string;
    visibility: "private" | "team";
    direct_survivor: boolean;
    privileged_team_survivor: boolean;
    ordinary_team_survivor: boolean;
  }>(
    `SELECT p.id, p.name, p.team_id, p.visibility,
            EXISTS (
              SELECT 1
                FROM project_collaborators pc
                JOIN users u ON u.id = pc.user_id
               WHERE pc.project_id = p.id
                 AND pc.user_id <> $1
                 AND u.email_verified = TRUE
                 AND u.disabled = FALSE
            ) AS direct_survivor,
            EXISTS (
              SELECT 1
                FROM memberships m
                JOIN users u ON u.id = m.user_id
               WHERE m.team_id = p.team_id
                 AND m.user_id <> $1
                 AND m.role IN ('owner', 'admin')
                 AND u.email_verified = TRUE
                 AND u.disabled = FALSE
            ) AS privileged_team_survivor,
            (${survivingTeamMemberSql("p.team_id", "$1")} AND p.visibility = 'team') AS ordinary_team_survivor
       FROM projects p
      WHERE p.created_by = $1
      ORDER BY p.id`,
    [userId],
  );

  const classified: DeletionProject[] = projects.rows.map((row) => ({
    id: row.id,
    name: row.name,
    team_id: row.team_id,
    visibility: row.visibility,
    survivor_paths: [
      ...(row.direct_survivor ? ["direct_collaborator"] : []),
      ...(row.privileged_team_survivor ? ["team_owner_or_admin"] : []),
      ...(row.ordinary_team_survivor ? ["team_visibility_member"] : []),
    ],
  }));
  const deleted = classified.filter((project) => project.survivor_paths.length === 0);
  const retained = classified.filter((project) => project.survivor_paths.length > 0);
  const deletedIds = deleted.map((project) => project.id);

  const ownershipConflicts = await db.query<{ team_id: string; team_name: string }>(
    `SELECT team.id AS team_id, team.name AS team_name
       FROM memberships deleting_membership
       JOIN teams team ON team.id = deleting_membership.team_id
      WHERE deleting_membership.user_id = $1
        AND deleting_membership.role = 'owner'
        AND EXISTS (
          SELECT 1 FROM memberships member
          JOIN users member_user ON member_user.id = member.user_id
           WHERE member.team_id = team.id AND member.user_id <> $1
             AND member_user.email_verified = TRUE AND member_user.disabled = FALSE
        )
        AND NOT EXISTS (
          SELECT 1 FROM memberships successor
          JOIN users successor_user ON successor_user.id = successor.user_id
           WHERE successor.team_id = team.id AND successor.user_id <> $1
             AND successor.role = 'owner'
             AND successor_user.email_verified = TRUE AND successor_user.disabled = FALSE
        )
      ORDER BY team.id`,
    [userId],
  );

  const counts = await db.query<{
    private_chat_count: string;
    file_count: string;
    artifact_count: string;
    video_count: string;
    video_asset_count: string;
    video_comment_count: string;
    video_job_count: string;
    published_copy_count: string;
    comment_count: string;
    showcase_count: string;
  }>(
    `SELECT
       (SELECT COUNT(*) FROM tasks t
         LEFT JOIN projects p ON p.id = t.project_id
        WHERE ${deletableAccountTaskSql("t", "p")})::text AS private_chat_count,
       (SELECT COUNT(*) FROM project_files pf WHERE pf.project_id = ANY($2::uuid[]))::text AS file_count,
       (SELECT COUNT(*) FROM project_files pf
         WHERE pf.project_id = ANY($2::uuid[]) AND pf.kind = 'generated_artifact')::text AS artifact_count,
       (SELECT COUNT(*) FROM video_projects video
          WHERE video.created_by = $1
            AND NOT ${survivingTeamMemberSql("video.team_id", "$1")})::text AS video_count,
       (SELECT COUNT(*) FROM video_assets asset
          JOIN video_projects video ON video.id = asset.video_project_id
         WHERE video.created_by = $1
           AND NOT ${survivingTeamMemberSql("video.team_id", "$1")})::text AS video_asset_count,
       (SELECT COUNT(*) FROM video_comments comment
          JOIN video_projects video ON video.id = comment.video_project_id
         WHERE video.created_by = $1
           AND NOT ${survivingTeamMemberSql("video.team_id", "$1")})::text AS video_comment_count,
       (SELECT COUNT(*) FROM video_generation_jobs job
          JOIN video_projects video ON video.id = job.video_project_id
         WHERE video.created_by = $1
           AND NOT ${survivingTeamMemberSql("video.team_id", "$1")})::text AS video_job_count,
       (SELECT COUNT(*) FROM site_publishes sp
         JOIN sites s ON s.id = sp.site_id WHERE s.project_id = ANY($2::uuid[]))::text AS published_copy_count,
       ((SELECT COUNT(*) FROM agent_task_comments c
          JOIN tasks t ON t.id = c.task_id
          LEFT JOIN projects p ON p.id = t.project_id
         WHERE ${deletableAccountTaskSql("t", "p")})
        + (SELECT COUNT(*) FROM forum_posts WHERE created_by = $1)
        + (SELECT COUNT(*) FROM forum_comments WHERE created_by = $1))::text AS comment_count,
       (SELECT COUNT(*) FROM gallery_items gi WHERE gi.submitted_by = $1 OR gi.added_by = $1)::text AS showcase_count`,
    [userId, deletedIds],
  );
  const row = counts.rows[0];
  if (!row) throw new Error("ACCOUNT_DELETION_INVENTORY_READ_FAILED");

  return {
    user_id: userId,
    deleted_project_ids: deletedIds,
    retained_project_ids: retained.map((project) => project.id),
    deleted_forever: {
      projects: deleted.map(({ id, name }) => ({ id, name })),
      private_chat_count: Number(row.private_chat_count),
      file_count: Number(row.file_count),
      artifact_count: Number(row.artifact_count),
      video_count: Number(row.video_count),
      video_asset_count: Number(row.video_asset_count),
      video_comment_count: Number(row.video_comment_count),
      video_job_count: Number(row.video_job_count),
      published_copy_count: Number(row.published_copy_count),
      comment_count: Number(row.comment_count),
      showcase_count: Number(row.showcase_count),
    },
    stays_with_your_team: { projects: retained.map(({ id, name }) => ({ id, name })) },
    classification_inputs: classified,
    ownership_conflicts: ownershipConflicts.rows,
  };
}

export function publicDeletionPreview(inventory: AccountDeletionInventory, previewId: string, expiresAt: Date) {
  return {
    preview_id: previewId,
    expires_at: expiresAt.toISOString(),
    deleted_forever: {
      ...inventory.deleted_forever,
      projects: inventory.deleted_forever.projects.map(({ name }) => ({ name })),
    },
    stays_with_your_team: {
      projects: inventory.stays_with_your_team.projects.map(({ name }) => ({ name })),
      explanation: "Their chats, files, artifacts, and results stay available to your teammates.",
    },
    can_confirm: inventory.ownership_conflicts.length === 0,
    blocking_message:
      inventory.ownership_conflicts.length > 0
        ? "Transfer team ownership before deleting your account. No changes have been made."
        : null,
  };
}
