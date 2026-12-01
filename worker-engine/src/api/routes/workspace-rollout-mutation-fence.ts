import type { PoolClient } from "pg";
import { authorizeWorkspaceSyncProjection } from "@/agent/workspace-sync-admission.ts";
import type { ProjectAccessContext } from "@/api/middleware/project-access.ts";
import type { PgPool } from "@/db/pool.ts";
import { isProjectFilesWriteOnDrive } from "@/project-files/drive-write-through.ts";
import { NotFoundError, WorkerError } from "@/shared/index.ts";
import {
  assertProjectWorkspaceFilesMutationAllowed,
  assertProjectWorkspaceRolloutAdmissionAllowed,
} from "@/workspace-rollout/workspace-project-rollout-state.ts";

type ProjectMutationHandler = (request: Request, context: ProjectAccessContext) => Promise<Response>;

/**
 * Shared admission fence for every Files/folders mutation surface.
 *
 * `allowUnderWorkspaceModel` exempts a handler from the shared-mode refusal
 * only. Every other admission check — the project row lock, the rollout state
 * assertion that keeps writes out during a migration — still runs, so an
 * exempt route is serialised against quiesce exactly like a fenced one.
 *
 * The exemption exists because the refusal is broader than its cause. A
 * Files-page write used to drift from the workspace because it wrote `name` and
 * `parent_folder_id` without touching `metadata.source_path`: a later scan then
 * found the stale path missing and either re-inserted the row or soft-deleted
 * the user's. That is a property of writes that MOVE a file within the tree.
 * Deletion does not move anything, and the two halves of its round trip are
 * already handled: `deleteFile` mirrors into the workspace through
 * `enforceWorkspaceLifecycleState`, and `workspace-sync.ts` refuses to revive a
 * row whose `workspace_delete_authority` is `user` rather than `workspace_scan`.
 */
export function withProjectWorkspaceRolloutMutationFence(
  pool: PgPool,
  handler: ProjectMutationHandler,
  options: { allowUnderWorkspaceModel?: boolean } = {},
): ProjectMutationHandler {
  return async (request, context) => {
    return withProjectWorkspaceMutationLease(pool, context.projectId, () => handler(request, context), {
      allowUnderWorkspaceModel: options.allowUnderWorkspaceModel === true,
    });
  };
}

/**
 * Holds a project-row lock for the complete mutation. Quiesce takes FOR UPDATE
 * on the same row, so it cannot establish its snapshot boundary until every
 * already-admitted writer has committed or failed.
 */
export async function withProjectWorkspaceMutationLease<T>(
  pool: PgPool,
  projectId: string,
  mutate: (client: PoolClient) => Promise<T>,
  options: { allowUnderWorkspaceModel?: boolean } = {},
): Promise<T> {
  // On the project VM every Files write lands on the Drive first (the one tree),
  // so shared mode no longer has to hold Files read-only there.
  const allowUnderWorkspaceModel =
    options.allowUnderWorkspaceModel === true || (await isProjectFilesWriteOnDrive(projectId));
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const project = await client.query<{ workspace_model_enabled: boolean }>(
      `SELECT workspace_model_enabled FROM projects WHERE id = $1 AND status = 'active' FOR KEY SHARE`,
      [projectId],
    );
    if (!project.rows[0]) throw new NotFoundError("project", projectId);
    await assertProjectWorkspaceFilesMutationAllowed(client, projectId, { allowUnderWorkspaceModel });
    // The canonical project tree is the sole write authority in shared mode for
    // anything that writes a path: agent workspace sync projects canonical bytes
    // into project_files without using this HTTP fence, so a second writer that
    // changes where a file lives drifts from it. Such mutations stay read-only
    // until a crash-safe filesystem + DB dual-write protocol exists.
    if (project.rows[0].workspace_model_enabled && !allowUnderWorkspaceModel) {
      throw new WorkerError(
        "Files and folders are read-only while shared workspace mode is enabled",
        "PROJECT_WORKSPACE_FILES_MUTATION_UNAVAILABLE",
        409,
      );
    }
    // The fence is also a database trigger, which admits a write to a shared-mode
    // project only under the projection marker. An exempt mutation has to take it
    // inside this same transaction, exactly as the chat-attachment lease does, or
    // the trigger refuses what the checks above just allowed.
    if (project.rows[0].workspace_model_enabled && allowUnderWorkspaceModel) {
      await authorizeWorkspaceSyncProjection(client);
    }
    const result = await mutate(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Dedicated lease for prompt-attachment staging. Shared-mode callers receive
 * the same transaction-local admission marker as workspace-sync; flag-off
 * callers retain the same rollout-state checks without the marker.
 */
export async function withProjectWorkspaceChatAttachmentLease<T>(
  pool: PgPool,
  projectId: string,
  mutate: (client: PoolClient, workspaceModelEnabled: boolean) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const project = await client.query<{ workspace_model_enabled: boolean }>(
      `SELECT workspace_model_enabled FROM projects WHERE id = $1 AND status = 'active' FOR KEY SHARE`,
      [projectId],
    );
    const row = project.rows[0];
    if (!row) throw new NotFoundError("project", projectId);
    await assertProjectWorkspaceRolloutAdmissionAllowed(client, projectId);
    if (row.workspace_model_enabled) await authorizeWorkspaceSyncProjection(client);
    const result = await mutate(client, row.workspace_model_enabled);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
