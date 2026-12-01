import type { PgPool } from "@/db/pool.ts";

/**
 * Server-owned prompt binding captured when a queued follow-up is accepted.
 * The version is carried through the queue so later skill updates cannot
 * change what the accepted turn executes.
 */
export interface PromptSkillBindingSnapshot {
  skillId: string;
  versionId: string | null;
  teamId: string;
  userId: string;
}

export async function bindPromptSkillSnapshots(
  pool: PgPool,
  messageId: string,
  snapshots: readonly PromptSkillBindingSnapshot[],
): Promise<void> {
  for (const snapshot of snapshots) {
    await pool.query(
      `INSERT INTO skill_bindings (
         skill_id,
         version_id,
         team_id,
         scope_type,
         scope_id,
         enabled,
         priority,
         settings,
         created_by
       )
       VALUES ($1, $2, $3, 'prompt', $4, TRUE, 0, '{"mode":"prompt"}'::jsonb, $5)
       ON CONFLICT (
         team_id,
         scope_type,
         COALESCE(scope_id, '00000000-0000-0000-0000-000000000000'::uuid),
         skill_id
       )
       DO UPDATE SET
         enabled = TRUE,
         version_id = COALESCE(skill_bindings.version_id, EXCLUDED.version_id),
         settings = EXCLUDED.settings,
         created_by = EXCLUDED.created_by`,
      [snapshot.skillId, snapshot.versionId, snapshot.teamId, messageId, snapshot.userId],
    );
  }
}
