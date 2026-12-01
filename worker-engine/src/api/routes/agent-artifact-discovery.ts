import { discoverArtifacts, withArtifactDownloadUrls } from "@/agent/artifact-discovery.ts";
import type { AgentSessionStore } from "@/agent/session.ts";
import { resolveExistingChatContextForTaskWorkspace } from "@/agent/workspace.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { requireAgentSessionViewer } from "@/api/middleware/require-owner.ts";
import { jsonResponse } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  createProjectTreeFilesSource,
  filesArtifactDiscoveryTree,
  sessionTreeIsOnDrive,
} from "@/project-files/project-tree-files-source.ts";
import { coalesceWithOneRerun } from "@/shared/coalesce-with-one-rerun.ts";
import { isValidUUID, NotFoundError, ValidationError } from "@/shared/index.ts";
import { createLogger } from "@/shared/logger.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { getStorageDriver } from "@/storage/index.ts";

const log = createLogger("artifact-discovery");

/**
 * How long one chat's artifact scan may run before it is abandoned and the chat
 * is freed for a fresh scan. A Drive scan of a 17k-file project takes about 1 s
 * warm and 3-4 s cold; the slowest seen was about 128 s, on 8 Oct, when forty
 * scans of one chat ran at once and starved the database. 180 s sits well above
 * both and below the server's 255 s idle cutoff, so the caller still gets the
 * error instead of a dropped connection.
 */
const ARTIFACT_SCAN_DEADLINE_MS = 180_000;

export function createAgentArtifactDiscoveryHandler(
  pool: PgPool,
  store: AgentSessionStore,
  storage?: Pick<StorageDriver, "head" | "getStream">,
) {
  // A scan past its deadline fails its callers with the route's usual error and
  // frees the chat, so one that never ends cannot hold the chat's files until restart.
  const coalesce = coalesceWithOneRerun<ReturnType<typeof withArtifactDownloadUrls>>({
    timeoutMs: ARTIFACT_SCAN_DEADLINE_MS,
    onTimeout: (sessionId) =>
      log.warn("artifact scan passed its deadline and was abandoned", {
        session_id: sessionId,
        deadline_ms: ARTIFACT_SCAN_DEADLINE_MS,
      }),
  });
  return async function handleAgentArtifactDiscovery(
    _req: Request,
    sessionId: string,
    ctx: AuthContext,
  ): Promise<Response> {
    if (!isValidUUID(sessionId)) throw new ValidationError("session_id must be a valid UUID");
    await requireAgentSessionViewer(pool, sessionId, ctx);
    const session = await store.getById(sessionId);
    if (!session) throw new NotFoundError("Session", sessionId);
    // Access is checked per caller above; only the scan itself is shared. The UI
    // asks again on every artifact write and settled run and retries a slow answer
    // after 30 s: on 8 Oct one chat had about forty scans of its project running
    // at once, each about 128 s, and they starved the database for everyone.
    return jsonResponse(
      await coalesce(session.id, async () => {
        const chatContextRoot = await resolveExistingChatContextForTaskWorkspace(
          pool,
          session.task_id,
          session.cwd_path,
        );
        const task = await pool.query<{ project_id: string | null }>(`SELECT project_id FROM tasks WHERE id = $1`, [
          session.task_id,
        ]);
        const projectId = task.rows[0]?.project_id ?? null;
        // A Drive project's host folder is empty or a frozen old copy; Files mirrors the Drive.
        const tree =
          projectId && (await sessionTreeIsOnDrive(projectId, session.cwd_path))
            ? filesArtifactDiscoveryTree(createProjectTreeFilesSource(pool, storage ?? getStorageDriver(), projectId))
            : undefined;
        return withArtifactDownloadUrls(
          await discoverArtifacts(session.cwd_path, { chatContextRoot, tree }),
          session.id,
        );
      }),
    );
  };
}
