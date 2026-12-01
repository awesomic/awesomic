import type { PgPool } from "@/db/pool.ts";
import { marketplaceTalentChatOtherAuthorSql } from "@/projects/collaboration.ts";
import { type CapabilitySkill, SKILL_HANDBOOKS } from "./capabilities/metadata.ts";
import { USER_TURN_MESSAGE_TYPES_SQL } from "./user-turn-message-types.ts";

const RUNTIME_BASE_SKILLS: readonly CapabilitySkill[] = ["artifact-planning", "workspace-safety"];
const SYSTEM_SKILL_SET = new Set<string>(SKILL_HANDBOOKS);
const SOURCE_SCOPE_RANK: Record<ResolvedSkillSourceScope, number> = {
  prompt_slash: 4,
  task_pinned: 3,
  project_always_on: 2,
  user_always_on: 2,
  team_always_on: 1,
};

interface TaskSkillScopeRow {
  team_id: string | null;
  project_id: string | null;
  created_by: string | null;
  actor_user_id: string | null;
}

type ResolvedSkillSourceScope =
  | "team_always_on"
  | "user_always_on"
  | "project_always_on"
  | "task_pinned"
  | "prompt_slash";

interface BoundSkillRow {
  skill_id: string;
  version_id: string | null;
  source_scope_id: string | null;
  team_id: string;
  user_id: string | null;
  slug: string;
  source_kind: "system" | "manual" | "github";
  source_scope: ResolvedSkillSourceScope;
}

export interface ResolvedRuntimeSkillBinding {
  skillId: string;
  versionId: string | null;
  sourceScopeId: string | null;
  teamId: string;
  userId: string | null;
  slug: string;
  sourceKind: "system" | "manual" | "github";
  sourceScope: ResolvedSkillSourceScope;
}

export interface ResolvedRuntimeSkillState {
  skills: string[];
  bindings: ResolvedRuntimeSkillBinding[];
  teamId: string | null;
  userId: string | null;
}

interface SkillUsageEventBinding {
  skillId: string;
  versionId: string | null;
  teamId: string;
  userId: string | null;
  sourceScope: string;
}

interface RuntimeSkillRow {
  skill_id: string;
  version_id: string | null;
  slug: string;
}

export async function resolveTaskRuntimeSkillState(
  pool: PgPool,
  taskId: string,
  messageId?: string,
  sessionId?: string,
): Promise<ResolvedRuntimeSkillState> {
  const taskResult = await pool.query<TaskSkillScopeRow>(
    `SELECT t.team_id::text,
            t.project_id::text,
            t.created_by::text,
            CASE
              WHEN current_session.id IS NOT NULL
               AND current_message.content #>> '{author,id}' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
                THEN current_message.content #>> '{author,id}'
              ELSE NULL
            END AS actor_user_id
       FROM tasks t
       LEFT JOIN agent_messages current_message
         ON current_message.id = $2::uuid
        AND current_message.role = 'user'
        AND current_message.message_type IN ${USER_TURN_MESSAGE_TYPES_SQL}
       LEFT JOIN agent_sessions current_session
         ON current_session.id = current_message.session_id
        AND current_session.task_id = t.id
        AND ($3::uuid IS NULL OR current_session.id = $3::uuid)
      WHERE t.id = $1
      LIMIT 1`,
    [taskId, messageId ?? null, sessionId ?? null],
  );
  const task = taskResult.rows[0];
  if (!task?.team_id) return { skills: [], bindings: [], teamId: null, userId: null };
  const runtimeUserId = messageId ? task.actor_user_id : task.created_by;
  if (!runtimeUserId) return { skills: [], bindings: [], teamId: task.team_id, userId: null };

  const params: unknown[] = [task.team_id, taskId];
  const scopes = ["(sb.scope_type = 'task' AND sb.scope_id = $2)"];
  if (task.project_id) {
    params.push(task.project_id);
    scopes.push(
      `(sb.scope_type = 'project' AND sb.scope_id = $${params.length} AND sb.settings->>'mode' = 'always_on')`,
    );
  }
  params.push(runtimeUserId);
  const currentActorParameter = params.length;
  // A client writing in a Marketplace talent's chat never gets the talent team's skills.
  scopes.unshift(
    `(sb.scope_type = 'team' AND sb.scope_id IS NULL AND sb.settings->>'mode' = 'always_on'
      AND NOT ${marketplaceTalentChatOtherAuthorSql("$2::uuid", `$${currentActorParameter}::text`)})`,
  );
  scopes.push(
    `(sb.scope_type = 'user' AND sb.scope_id::text = $${currentActorParameter}::text AND sb.created_by::text = $${currentActorParameter}::text)`,
  );
  if (messageId) {
    params.push(messageId);
    const currentMessageParameter = params.length;
    if (sessionId) {
      params.push(sessionId);
      const sessionParameter = params.length;
      // A selected Skill is already durable on its user message. Resume may
      // reuse that explicit selection, but never derive a Skill from prompt
      // text, artifact names, or the currently open file.
      scopes.push(`(sb.scope_type = 'prompt' AND sb.scope_id = COALESCE(
        (SELECT current_binding.scope_id
          FROM skill_bindings current_binding
         WHERE current_binding.scope_type = 'prompt'
            AND current_binding.team_id = $1
            AND current_binding.enabled = TRUE
            AND current_binding.created_by::text = $${currentActorParameter}::text
            AND current_binding.scope_id = $${currentMessageParameter}
          LIMIT 1),
        (SELECT prior_binding.scope_id
           FROM agent_messages prior_message
          JOIN skill_bindings prior_binding
             ON prior_binding.scope_type = 'prompt'
            AND prior_binding.team_id = $1
            AND prior_binding.enabled = TRUE
            AND prior_binding.created_by::text = $${currentActorParameter}::text
            AND prior_binding.scope_id = prior_message.id
          WHERE prior_message.session_id = $${sessionParameter}
            AND prior_message.role = 'user'
            AND prior_message.message_type = 'message'
            AND prior_message.content #>> '{author,id}' = $${currentActorParameter}::text
            AND prior_message.seq < (
              SELECT current_message.seq
                FROM agent_messages current_message
               WHERE current_message.id = $${currentMessageParameter}
                 AND current_message.session_id = $${sessionParameter}
               LIMIT 1
            )
          ORDER BY prior_message.seq DESC
          LIMIT 1)
      ))`);
    } else {
      scopes.push(`(sb.scope_type = 'prompt' AND sb.scope_id = $${currentMessageParameter})`);
    }
  }

  const bindingResult = await pool.query<BoundSkillRow>(
    `SELECT
        s.id::text AS skill_id,
        COALESCE(sb.version_id, s.latest_version_id)::text AS version_id,
        sb.scope_id::text AS source_scope_id,
        sb.team_id::text AS team_id,
        $${currentActorParameter}::text AS user_id,
        s.slug,
        s.source_kind,
        CASE sb.scope_type
          WHEN 'prompt' THEN 'prompt_slash'
          WHEN 'task' THEN 'task_pinned'
          WHEN 'project' THEN 'project_always_on'
          WHEN 'user' THEN 'user_always_on'
          WHEN 'team' THEN 'team_always_on'
        END AS source_scope
       FROM skill_bindings sb
       JOIN skills s ON s.id = sb.skill_id
      WHERE sb.team_id = $1
        AND sb.enabled = TRUE
        AND s.status = 'active'
        AND s.source_kind IN ('system', 'manual')
        AND (sb.scope_type = 'prompt' OR s.kind = 'skill')
        AND (
          (sb.scope_type = 'prompt' AND sb.created_by::text = $${currentActorParameter}::text)
          OR (
            sb.scope_type <> 'prompt'
            AND (
              s.source_kind = 'system'
              OR s.created_by::text = $${currentActorParameter}::text
              OR (s.owner_team_id = $1 AND s.visibility <> 'private'
                  AND NOT ${marketplaceTalentChatOtherAuthorSql("$2::uuid", `$${currentActorParameter}::text`)})
              OR s.visibility IN ('public', 'community')
            )
          )
        )
        AND (${scopes.join(" OR ")})
      ORDER BY
        CASE sb.scope_type
          WHEN 'prompt' THEN 4
          WHEN 'task' THEN 3
          WHEN 'project' THEN 2
          WHEN 'user' THEN 2
          WHEN 'team' THEN 1
          ELSE 0
        END DESC,
        sb.priority DESC,
        sb.created_at ASC,
        s.slug ASC`,
    params,
  );

  const selected = new Set<CapabilitySkill>(RUNTIME_BASE_SKILLS);
  const manualSelected = new Set<string>();
  const bindingsBySkill = new Map<string, ResolvedRuntimeSkillBinding>();
  for (const row of bindingResult.rows) {
    const isSystemSkill = row.source_kind === "system" && SYSTEM_SKILL_SET.has(row.slug);
    if (isSystemSkill) selected.add(row.slug as CapabilitySkill);
    else if (row.source_kind === "manual") manualSelected.add(row.slug);
    else continue;
    const existing = bindingsBySkill.get(row.skill_id);
    if (existing && SOURCE_SCOPE_RANK[existing.sourceScope] >= SOURCE_SCOPE_RANK[row.source_scope]) continue;
    bindingsBySkill.set(row.skill_id, {
      skillId: row.skill_id,
      versionId: row.version_id,
      sourceScopeId: row.source_scope_id,
      teamId: row.team_id,
      userId: row.user_id,
      slug: row.slug,
      sourceKind: row.source_kind,
      sourceScope: row.source_scope,
    });
  }
  if (bindingsBySkill.size === 0) return { skills: [], bindings: [], teamId: task.team_id, userId: runtimeUserId };
  return {
    skills: [...SKILL_HANDBOOKS.filter((skill) => selected.has(skill)), ...[...manualSelected].sort()],
    bindings: [...bindingsBySkill.values()],
    teamId: task.team_id,
    userId: runtimeUserId,
  };
}

export async function resolveTaskRuntimeSkills(
  pool: PgPool,
  taskId: string,
  messageId?: string,
  sessionId?: string,
): Promise<string[]> {
  return (await resolveTaskRuntimeSkillState(pool, taskId, messageId, sessionId)).skills;
}

export async function recordResolvedSkillUsage(
  pool: PgPool,
  input: {
    taskId: string;
    sessionId: string;
    bindings: readonly ResolvedRuntimeSkillBinding[];
    runtimeSkills?: readonly string[];
    teamId?: string | null;
    userId?: string | null;
  },
): Promise<void> {
  const eventBindings: SkillUsageEventBinding[] = input.bindings.map((binding) => ({
    skillId: binding.skillId,
    versionId: binding.versionId,
    teamId: binding.teamId,
    userId: binding.userId,
    sourceScope: binding.sourceScope,
  }));
  const runtimeBindings = await resolveRuntimeSystemSkillUsageBindings(pool, input, input.bindings);
  eventBindings.push(...runtimeBindings);
  if (eventBindings.length === 0) return;

  const values: string[] = [];
  const params: unknown[] = [];
  eventBindings.forEach((binding, index) => {
    const base = index * 7;
    values.push(
      `($${base + 1}::uuid, $${base + 2}::uuid, $${base + 3}::uuid, $${base + 4}::uuid, $${base + 5}::uuid, $${base + 6}::uuid, $${base + 7})`,
    );
    params.push(
      binding.skillId,
      binding.versionId,
      binding.teamId,
      binding.userId,
      input.taskId,
      input.sessionId,
      binding.sourceScope,
    );
  });

  const inserted = await pool.query<{ skill_id: string }>(
    `INSERT INTO skill_usage_events (
         skill_id,
         version_id,
         team_id,
         user_id,
         task_id,
         session_id,
         source_scope
       )
       VALUES ${values.join(", ")}
       RETURNING skill_id`,
    params,
  );

  const skillIds = [...new Set(inserted.rows.map((row) => row.skill_id))];
  if (skillIds.length === 0) return;

  await pool.query(
    `INSERT INTO skill_stats (skill_id, runs_count, last_used_at)
     SELECT
       skill_id,
       COUNT(*)::int,
       MAX(created_at)
     FROM skill_usage_events
     WHERE skill_id = ANY($1::uuid[])
     GROUP BY skill_id
     ON CONFLICT (skill_id) DO UPDATE SET
       runs_count = EXCLUDED.runs_count,
       last_used_at = EXCLUDED.last_used_at`,
    [skillIds],
  );
}

async function resolveRuntimeSystemSkillUsageBindings(
  pool: PgPool,
  input: {
    runtimeSkills?: readonly string[];
    teamId?: string | null;
    userId?: string | null;
  },
  boundSkills: readonly ResolvedRuntimeSkillBinding[],
): Promise<SkillUsageEventBinding[]> {
  const runtimeSkills = input.runtimeSkills ?? [];
  if (runtimeSkills.length === 0) return [];

  const teamId = input.teamId ?? boundSkills[0]?.teamId ?? null;
  if (!teamId) return [];

  const boundSlugs = new Set(boundSkills.map((binding) => binding.slug));
  const slugs = [
    ...new Set(
      runtimeSkills.filter((skill): skill is CapabilitySkill => SYSTEM_SKILL_SET.has(skill) && !boundSlugs.has(skill)),
    ),
  ];
  if (slugs.length === 0) return [];

  const result = await pool.query<RuntimeSkillRow>(
    `SELECT id::text AS skill_id, latest_version_id::text AS version_id, slug
       FROM skills
      WHERE slug = ANY($1::text[])
        AND source_kind = 'system'
        AND status = 'active'`,
    [slugs],
  );

  return result.rows.map((row) => ({
    skillId: row.skill_id,
    versionId: row.version_id,
    teamId,
    userId: input.userId ?? boundSkills[0]?.userId ?? null,
    sourceScope: "runtime_auto",
  }));
}
