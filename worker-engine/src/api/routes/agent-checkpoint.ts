import { createCheckpoint, listCheckpoints, restoreCheckpoint } from "@/agent/checkpoints.ts";
import type { AgentSession, AgentSessionStore } from "@/agent/session.ts";
import { isClaimedProjectWorkspace } from "@/agent/workspace.ts";
import { syncWorkspaceToProjectFiles } from "@/agent/workspace-sync.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { requireAgentSessionOwnerOrAdmin, requireAgentSessionViewer } from "@/api/middleware/require-owner.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { isProjectFilesWriteOnDrive } from "@/project-files/drive-write-through.ts";
import { isValidUUID, NotFoundError, ValidationError, WorkerError } from "@/shared/index.ts";

const CHECKPOINT_ON_DRIVE_CODE = "CHECKPOINT_UNAVAILABLE_ON_PROJECT_DRIVE";
const CHECKPOINT_ON_SHARED_PROJECT_CODE = "CHECKPOINT_UNAVAILABLE_ON_SHARED_PROJECT";

/**
 * A checkpoint snapshots and restores a whole tree, so it only makes sense while
 * that tree belongs to this chat alone. In project mode it does not:
 * `cwd_path` IS the project's canonical root (`resolveProjectWorkspacePath`),
 * the one tree every chat in the project works in. `restoreCheckpoint` clears it
 * and copies a snapshot over it, so one chat rolling itself back deletes what its
 * siblings wrote, and the follow-up `syncWorkspaceToProjectFiles` — running with
 * no `touchedFiles`, hence a full project sweep — then tombstones those paths in
 * Files too.
 *
 * One predicate decides the refusal: is this session's claimed cwd the shared
 * canonical project root. Whether the project is on its Drive only chooses which
 * reason the caller is told, because a Drive project fails for a second,
 * narrower reason as well — the worker's host copy of its tree is stale (Drive
 * turns no longer pull it), so restoring it would write old bytes into Files and
 * the next mirror refresh would silently flip them back.
 *
 * Files version history is the per-file restore in both cases; it attributes
 * each path to the chat that wrote it, which a whole-tree snapshot cannot.
 */
async function assertCheckpointTreeBelongsToThisChat(pool: PgPool, session: AgentSession): Promise<void> {
  const task = await pool.query<{ project_id: string | null }>(`SELECT project_id FROM tasks WHERE id = $1`, [
    session.task_id,
  ]);
  const projectId = task.rows[0]?.project_id ?? null;
  if (!projectId || !isClaimedProjectWorkspace(projectId, session.cwd_path)) return;
  if (await isProjectFilesWriteOnDrive(projectId)) {
    throw new WorkerError(
      "This project's files live on its project computer. Restore a file from its version history in Files instead.",
      CHECKPOINT_ON_DRIVE_CODE,
      409,
    );
  }
  throw new WorkerError(
    "Every chat in this project shares its files, so one chat's checkpoint cannot be restored without overwriting the other chats' work. Restore a file from its version history in Files instead.",
    CHECKPOINT_ON_SHARED_PROJECT_CODE,
    409,
  );
}

export function createAgentCheckpointHandler(
  pool: PgPool,
  store: AgentSessionStore,
  options: { artifactsRoot?: string; syncWorkspace?: typeof syncWorkspaceToProjectFiles } = {},
) {
  return {
    async create(req: Request, sessionId: string, ctx: AuthContext): Promise<Response> {
      if (!isValidUUID(sessionId)) throw new ValidationError("session_id must be a valid UUID");
      await requireAgentSessionOwnerOrAdmin(pool, sessionId, ctx);
      const session = await store.getById(sessionId);
      if (!session) throw new NotFoundError("Session", sessionId);
      await assertCheckpointTreeBelongsToThisChat(pool, session);
      const body = await readJsonBody<unknown>(req).catch(() => ({}));
      const note =
        body && typeof body === "object" && typeof (body as Record<string, unknown>).note === "string"
          ? ((body as Record<string, unknown>).note as string)
          : null;
      const checkpoint = await createCheckpoint(pool, {
        taskId: session.task_id,
        sessionId: session.id,
        cwdPath: session.cwd_path,
        note,
        triggeredBy: "user",
        artifactsRoot: options.artifactsRoot,
      });
      return jsonResponse({ checkpointId: checkpoint.id }, 201);
    },

    async list(_req: Request, sessionId: string, ctx: AuthContext): Promise<Response> {
      if (!isValidUUID(sessionId)) throw new ValidationError("session_id must be a valid UUID");
      await requireAgentSessionViewer(pool, sessionId, ctx);
      const session = await store.getById(sessionId);
      if (!session) throw new NotFoundError("Session", sessionId);
      const items = await listCheckpoints(pool, sessionId);
      return jsonResponse({ items });
    },

    async restore(_req: Request, sessionId: string, checkpointId: string, ctx: AuthContext): Promise<Response> {
      if (!isValidUUID(sessionId)) throw new ValidationError("session_id must be a valid UUID");
      if (!isValidUUID(checkpointId)) throw new ValidationError("checkpoint_id must be a valid UUID");
      await requireAgentSessionOwnerOrAdmin(pool, sessionId, ctx);
      const session = await store.getById(sessionId);
      if (!session) throw new NotFoundError("Session", sessionId);
      await assertCheckpointTreeBelongsToThisChat(pool, session);
      const result = await restoreCheckpoint(pool, sessionId, checkpointId, { artifactsRoot: options.artifactsRoot });
      const syncWorkspace = options.syncWorkspace ?? syncWorkspaceToProjectFiles;
      const sync = await syncWorkspace(pool, {
        taskId: session.task_id,
        sessionId,
        checkpointId: result.restoredCheckpoint.id,
        cwdPath: session.cwd_path,
        sourceKind: "checkpoint_restore",
      });
      return jsonResponse({
        checkpointId: result.safetyCheckpoint.id,
        restoredFromId: result.restoredFrom.id,
        filesSynced: sync.synced,
        filesSkipped: sync.skipped,
      });
    },
  };
}
