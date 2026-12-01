import type { PoolClient } from "pg";

export const WORKSPACE_SYNC_PROJECTION_ADMISSION_SETTING = "somic.workspace_sync_projection";

type TransactionClient = Pick<PoolClient, "query">;

/**
 * Admit canonical-workspace projection for this transaction only. Migration 196
 * recognizes this marker exclusively for an already-enabled rollout; every
 * other rollout state remains fenced.
 */
export async function authorizeWorkspaceSyncProjection(client: TransactionClient): Promise<void> {
  await client.query(`SELECT set_config($1, 'on', true)`, [WORKSPACE_SYNC_PROJECTION_ADMISSION_SETTING]);
}

/**
 * Take the database fence's admission marker for a user's delete or undo, when
 * the project is in shared workspace mode.
 *
 * Reads the project's own flag rather than accepting one from the caller: the
 * marker admits a write past migration 196, so what it is granted for has to be
 * derived from server state, never from anything a request can influence. On a
 * project that is not in shared mode the fence is not in play and no marker is
 * taken, so the statement is skipped entirely.
 */
export async function admitWorkspaceModelLifecycleWrite(client: TransactionClient, projectId: string): Promise<void> {
  const project = await client.query<{ workspace_model_enabled: boolean }>(
    `SELECT workspace_model_enabled FROM projects WHERE id = $1`,
    [projectId],
  );
  if (project.rows[0]?.workspace_model_enabled === true) {
    await authorizeWorkspaceSyncProjection(client);
  }
}
