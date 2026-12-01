import { PROVIDER_SESSION_MODEL_OPTION } from "@/agent/claude-provider-session-policy.ts";
import { PROVIDER_SESSION_CORE_OPTION } from "@/agent/session.ts";
import type { WorkspaceSyncResult } from "@/agent/workspace-sync.ts";
import type { PgPool } from "@/db/pool.ts";
import { TARGET_BUSY_STATUSES } from "@/projects/chat-activity.ts";
import { type FilesMirrorRefreshResult, isFilesMirrorCaughtUp } from "@/queue/turn-workspace-export.ts";
import {
  CLOUD_RUNNER_FINAL_PULL_METADATA_KEY,
  CLOUD_RUNNER_NEVER_PROVISIONED_METADATA_KEY,
  cloudRunnerProvenEmptyRowSql,
} from "@/runtime/provider-auth-runtime-retirement.ts";
import { runnerProviderForTarget } from "@/runtime/runtime-backend-selection.ts";
import {
  CLOUD_RUNNER_NAME,
  isRunnerRuntimeProvider,
  RUNTIME_PROVIDER_CLOUD_RUNNER,
  type RunnerRuntimeProvider,
} from "@/runtime/runtime-wire.ts";
import type { CloudRunnerRetireResult } from "@/sandbox/cloud-runner/retire-guards.ts";
import { ProjectVmMoveRefreshError } from "@/sandbox/project-vm-errors.ts";
import { ConflictError, NotFoundError, ValidationError } from "@/shared/errors.ts";
import {
  PROJECT_RUNTIME_TARGET_CLOUD_RUNNER,
  type ProjectRuntimeTarget,
  readProjectRuntimeTarget,
} from "./project-runtime-target.ts";

export const PROJECT_RUNTIME_MOVE_MAX_BYTES = 16 * 1024 * 1024 * 1024;

const DURABLE_MOVE_SYNC_SKIP_REASONS = new Set(["unchanged", "deleted", "provider_internal"]);

/** A final runner pull is durable only when every user path reached Files or was already durable there. */
export function isWorkspaceSyncDurableForRuntimeMove(
  sync: Pick<
    WorkspaceSyncResult,
    "projectId" | "skippedFiles" | "unownedDeletionPaths" | "skippedNeverProjectedUploadPaths"
  >,
  projectId: string,
): boolean {
  return (
    sync.projectId === projectId &&
    (sync.skippedFiles ?? []).every((file) => DURABLE_MOVE_SYNC_SKIP_REASONS.has(file.reason)) &&
    (sync.unownedDeletionPaths?.length ?? 0) === 0 &&
    (sync.skippedNeverProjectedUploadPaths?.length ?? 0) === 0
  );
}

/** Move refusal codes about the hosted cloud runner; the code carries the runner's provider value. */
const CLOUD_RUNNER_NOT_CONFIGURED = `${PROJECT_RUNTIME_TARGET_CLOUD_RUNNER}_not_configured` as const;
const CLOUD_RUNNER_UNAVAILABLE = `${PROJECT_RUNTIME_TARGET_CLOUD_RUNNER}_unavailable` as const;
const CLOUD_RUNNER_REMOVAL_PENDING = `${PROJECT_RUNTIME_TARGET_CLOUD_RUNNER}_removal_pending` as const;

export const PROJECT_RUNTIME_MOVE_REFUSALS = [
  "already_on_target",
  "active_session",
  "files_too_large",
  "project_turn_lock",
  "vercel_lifecycle_lock",
  "drive_refresh",
  "stale_preview",
  "runner_attached",
  CLOUD_RUNNER_NOT_CONFIGURED,
  CLOUD_RUNNER_UNAVAILABLE,
  CLOUD_RUNNER_REMOVAL_PENDING,
  "active_session_guard",
  "pending_settlement",
  "dev_server_stop",
  "dev_server_operation",
  "final_pull",
] as const;
export type ProjectRuntimeMoveRefusal = (typeof PROJECT_RUNTIME_MOVE_REFUSALS)[number];

export interface ProjectRuntimeMovePreview {
  projectId: string;
  from: ProjectRuntimeTarget;
  to: ProjectRuntimeTarget;
  fileCount: number;
  totalBytes: number;
  staleFileCount: number;
  expected: { name: string; status: "active" | "archived" };
  blockers: Array<{ code: ProjectRuntimeMoveRefusal; message: string }>;
}

export interface ProjectRuntimeMoveResult {
  projectId: string;
  from: ProjectRuntimeTarget;
  to: ProjectRuntimeTarget;
  filesStayedOnOldComputer: number;
}

interface MoveDeps {
  pool: PgPool;
  withProjectTurnLock<T>(projectId: string, work: (fence: { isLost(): boolean }) => Promise<T>): Promise<T | null>;
  withVercelComputer<T>(
    projectId: string,
    work: (input: {
      retire(projectLockLost: () => boolean): Promise<FilesMirrorRefreshResult>;
      isLost(): boolean;
    }) => Promise<T>,
  ): Promise<T | null>;
  ensureCloudRunner(projectId: string): Promise<{
    outcome: string;
    attachment?: { server: { provider: unknown } };
  }>;
  isCloudRunnerConfigured(): boolean;
  retireCloudRunner(
    serverId: string,
    afterFinalPull: (input: { serverId: string; projectId: string }) => Promise<boolean>,
    assertProjectTurnLockHeld: () => void,
  ): Promise<CloudRunnerRetireResult>;
  persistPulledWorkspace(serverId: string, projectId: string, assertProjectTurnLockHeld: () => void): Promise<boolean>;
}

const COPY: Record<ProjectRuntimeMoveRefusal, string> = {
  already_on_target: "This project already uses that computer.",
  active_session: "Wait for every running or queued message in this project to finish.",
  files_too_large: "This project is over 16 GB, so it cannot be copied safely.",
  project_turn_lock: "A project write is in progress. Try again when it finishes.",
  vercel_lifecycle_lock: "The Vercel computer is busy. Try again when its current work finishes.",
  drive_refresh: "Files could not catch up with the Vercel computer, so nothing was changed.",
  stale_preview: "This project changed after the confirmation opened. Review it again before changing computers.",
  runner_attached: "Disconnect or cancel the project's existing runner setup before changing computers.",
  [CLOUD_RUNNER_NOT_CONFIGURED]: `${CLOUD_RUNNER_NAME} is not available here, so the project stays on Vercel.`,
  [CLOUD_RUNNER_UNAVAILABLE]: `The ${CLOUD_RUNNER_NAME} computer could not be prepared. The project remains assigned to ${CLOUD_RUNNER_NAME}.`,
  [CLOUD_RUNNER_REMOVAL_PENDING]: "The old computer is still being removed. Try again shortly.",
  active_session_guard: "A message became active while the computer was being changed.",
  pending_settlement: "A completed message is still saving its result. Try again shortly.",
  dev_server_stop: "The running app could not be stopped safely.",
  dev_server_operation: "Another operation on the project app is still in progress. Try again in a moment.",
  final_pull: "The latest files could not be saved, so the old computer was kept.",
};

function refused(code: ProjectRuntimeMoveRefusal): never {
  throw new ConflictError(COPY[code]);
}

async function facts(pool: PgPool, projectId: string) {
  const result = await pool.query<{
    exists: boolean;
    name: string | null;
    status: "active" | "archived" | null;
    active: boolean;
    file_count: string;
    total_bytes: string;
    stale_count: string;
    live_runner_providers: string[];
  }>(
    `SELECT EXISTS(SELECT 1 FROM projects WHERE id = $1) AS exists,
            (SELECT name FROM projects WHERE id = $1) AS name,
            (SELECT status FROM projects WHERE id = $1) AS status,
            EXISTS(SELECT 1 FROM agent_sessions s JOIN tasks t ON t.id = s.task_id
                    WHERE t.project_id = $1 AND s.status = ANY($2::text[])) AS active,
            COUNT(pf.id)::text AS file_count,
            COALESCE(SUM(COALESCE(pfv.size_bytes, pf.size_bytes, 0)), 0)::text AS total_bytes,
            COUNT(pf.id) FILTER (WHERE pf.metadata ->> 'mirror_stale' = 'true'
              AND pf.metadata ->> 'mirror_stale_version' = pf.current_version_id::text)::text AS stale_count,
            ARRAY(SELECT DISTINCT rs.provider
                    FROM runtime_servers rs
                   WHERE rs.project_id = $1
                     AND rs.status NOT IN ('deleted', 'provision_failed', 'quoted')) AS live_runner_providers
       FROM project_files pf
       LEFT JOIN project_file_versions pfv ON pfv.id = pf.current_version_id
      WHERE pf.project_id = $1 AND pf.deleted_at IS NULL`,
    [projectId, [...TARGET_BUSY_STATUSES]],
  );
  const row = result.rows[0];
  if (!row?.exists) throw new NotFoundError("project", projectId);
  if (!row.name || (row.status !== "active" && row.status !== "archived")) {
    throw new ValidationError("Project has an invalid persisted state");
  }
  return {
    active: row.active,
    fileCount: Number(row.file_count),
    totalBytes: Number(row.total_bytes),
    staleFileCount: Number(row.stale_count),
    liveRunnerProviders: row.live_runner_providers.filter(isRunnerRuntimeProvider),
    expected: { name: row.name, status: row.status },
  };
}

function hasForeignLiveRunner(providers: RunnerRuntimeProvider[], target: ProjectRuntimeTarget): boolean {
  return (
    target === PROJECT_RUNTIME_TARGET_CLOUD_RUNNER &&
    providers.some((provider) => provider !== runnerProviderForTarget(target))
  );
}

async function resetSessions(client: Pick<PgPool, "query">, projectId: string): Promise<void> {
  await client.query(
    `UPDATE agent_sessions s
        SET provider_session_id = NULL,
            provider_options = COALESCE(s.provider_options, '{}'::jsonb) - $2::text - $3::text,
            updated_at = NOW()
       FROM tasks t
      WHERE t.id = s.task_id AND t.project_id = $1
        AND s.provider_options ->> $2::text = 'thin'`,
    [projectId, PROVIDER_SESSION_CORE_OPTION, PROVIDER_SESSION_MODEL_OPTION],
  );
}

async function storeTarget(
  pool: PgPool,
  projectId: string,
  target: ProjectRuntimeTarget,
  expected: ProjectRuntimeMovePreview["expected"],
  assertCommitAllowed: () => void,
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const current = await client.query<{ name: string; status: string }>(
      "SELECT name, status FROM projects WHERE id = $1 FOR UPDATE",
      [projectId],
    );
    const row = current.rows[0];
    if (!row || row.name !== expected.name || row.status !== expected.status) refused("stale_preview");
    const active = await client.query(
      `SELECT 1 FROM agent_sessions s JOIN tasks t ON t.id = s.task_id
        WHERE t.project_id = $1 AND s.status = ANY($2::text[]) LIMIT 1`,
      [projectId, [...TARGET_BUSY_STATUSES]],
    );
    if (active.rowCount) refused("active_session");
    if (target === PROJECT_RUNTIME_TARGET_CLOUD_RUNNER) {
      await client.query(
        `UPDATE project_drive_state SET bootstrapped_drive_id = NULL, left_drive_at = NOW()
          WHERE project_id = $1 AND bootstrapped_drive_id IS NOT NULL`,
        [projectId],
      );
    }
    await client.query(
      `INSERT INTO project_runtime_target(project_id, target) VALUES($1, $2)
       ON CONFLICT(project_id) DO UPDATE SET target = EXCLUDED.target, updated_at = NOW()`,
      [projectId, target],
    );
    await resetSessions(client as unknown as Pick<PgPool, "query">, projectId);
    assertCommitAllowed();
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export function createProjectRuntimeMove(deps: MoveDeps) {
  const revalidate = async (
    projectId: string,
    expectedCurrentTarget: ProjectRuntimeTarget,
    moveTarget: ProjectRuntimeTarget,
    expected: ProjectRuntimeMovePreview["expected"],
  ): Promise<void> => {
    const [current, currentTarget] = await Promise.all([
      facts(deps.pool, projectId),
      readProjectRuntimeTarget(deps.pool, projectId),
    ]);
    if (
      currentTarget !== expectedCurrentTarget ||
      current.expected.name !== expected.name ||
      current.expected.status !== expected.status ||
      current.active
    ) {
      refused("stale_preview");
    }
    if (current.totalBytes > PROJECT_RUNTIME_MOVE_MAX_BYTES) refused("files_too_large");
    if (hasForeignLiveRunner(current.liveRunnerProviders, moveTarget)) refused("runner_attached");
  };

  const preview = async (projectId: string, target: ProjectRuntimeTarget): Promise<ProjectRuntimeMovePreview> => {
    if (target !== "vercel" && target !== PROJECT_RUNTIME_TARGET_CLOUD_RUNNER)
      throw new ValidationError("Unknown runtime target");
    const [from, state] = await Promise.all([
      readProjectRuntimeTarget(deps.pool, projectId),
      facts(deps.pool, projectId),
    ]);
    const blockers: ProjectRuntimeMovePreview["blockers"] = [];
    if (from === target) blockers.push({ code: "already_on_target", message: COPY.already_on_target });
    if (state.active) blockers.push({ code: "active_session", message: COPY.active_session });
    if (state.totalBytes > PROJECT_RUNTIME_MOVE_MAX_BYTES) {
      blockers.push({ code: "files_too_large", message: COPY.files_too_large });
    }
    if (hasForeignLiveRunner(state.liveRunnerProviders, target)) {
      blockers.push({ code: "runner_attached", message: COPY.runner_attached });
    }
    if (target === PROJECT_RUNTIME_TARGET_CLOUD_RUNNER && !deps.isCloudRunnerConfigured()) {
      blockers.push({ code: CLOUD_RUNNER_NOT_CONFIGURED, message: COPY[CLOUD_RUNNER_NOT_CONFIGURED] });
    }
    return { projectId, from, to: target, ...state, blockers };
  };

  const execute = async (
    projectId: string,
    target: ProjectRuntimeTarget,
    expected: ProjectRuntimeMovePreview["expected"],
  ): Promise<ProjectRuntimeMoveResult> => {
    const moved = await deps.withProjectTurnLock(projectId, async (projectFence) => {
      const checked = await preview(projectId, target);
      if (checked.expected.name !== expected.name || checked.expected.status !== expected.status)
        refused("stale_preview");
      if (checked.blockers[0]) refused(checked.blockers[0].code);
      if (projectFence.isLost()) refused("project_turn_lock");
      if (target === PROJECT_RUNTIME_TARGET_CLOUD_RUNNER) {
        if (!deps.isCloudRunnerConfigured()) refused(CLOUD_RUNNER_NOT_CONFIGURED);
        const result = await deps.withVercelComputer(projectId, async (computer) => {
          if (projectFence.isLost()) refused("project_turn_lock");
          if (computer.isLost()) refused("vercel_lifecycle_lock");
          await revalidate(projectId, "vercel", PROJECT_RUNTIME_TARGET_CLOUD_RUNNER, expected);
          let refreshed: FilesMirrorRefreshResult;
          try {
            refreshed = await computer.retire(() => projectFence.isLost());
          } catch (error) {
            if (projectFence.isLost()) refused("project_turn_lock");
            if (computer.isLost()) refused("vercel_lifecycle_lock");
            if (error instanceof ProjectVmMoveRefreshError) refused("drive_refresh");
            throw error;
          }
          if (refreshed.status !== "refreshed" || !isFilesMirrorCaughtUp(refreshed) || refreshed.trashSkipped) {
            refused("drive_refresh");
          }
          if (projectFence.isLost()) refused("project_turn_lock");
          if (computer.isLost()) refused("vercel_lifecycle_lock");
          await revalidate(projectId, "vercel", PROJECT_RUNTIME_TARGET_CLOUD_RUNNER, expected);
          if (projectFence.isLost()) refused("project_turn_lock");
          if (computer.isLost()) refused("vercel_lifecycle_lock");
          await storeTarget(deps.pool, projectId, PROJECT_RUNTIME_TARGET_CLOUD_RUNNER, expected, () => {
            if (projectFence.isLost()) refused("project_turn_lock");
            if (computer.isLost()) refused("vercel_lifecycle_lock");
          });
          // Every file the refresh could not bring to Files stays on the old computer: stale, too large, or
          // deliberately skipped by the mirror (a case-only twin of another file).
          return new Set([...refreshed.stalePaths, ...refreshed.tooLargePaths, ...refreshed.skippedPaths]).size;
        });
        if (result === null) refused("vercel_lifecycle_lock");
        const ensured = await deps.ensureCloudRunner(projectId);
        if (ensured.outcome !== "ready" || ensured.attachment?.server.provider !== RUNTIME_PROVIDER_CLOUD_RUNNER) {
          refused(CLOUD_RUNNER_UNAVAILABLE);
        }
        return {
          projectId,
          from: "vercel" as const,
          to: PROJECT_RUNTIME_TARGET_CLOUD_RUNNER,
          filesStayedOnOldComputer: result,
        };
      }

      const servers = await deps.pool.query<{
        id: string;
        status: string;
        final_pull: string | null;
        never_provisioned_empty: boolean;
      }>(
        `SELECT id, status, provider_metadata ->> $3 AS final_pull,
                ${cloudRunnerProvenEmptyRowSql("runtime_servers", "$2")} AS never_provisioned_empty
           FROM runtime_servers
          WHERE project_id = $1 AND provider = '${RUNTIME_PROVIDER_CLOUD_RUNNER}'
          ORDER BY created_at DESC`,
        [projectId, CLOUD_RUNNER_NEVER_PROVISIONED_METADATA_KEY, CLOUD_RUNNER_FINAL_PULL_METADATA_KEY],
      );
      await revalidate(projectId, PROJECT_RUNTIME_TARGET_CLOUD_RUNNER, "vercel", expected);
      let durabilityProven = false;
      const noProjectionNeeded = new Set(
        servers.rows
          .filter(
            (server) =>
              server.status === "deleted" &&
              (server.never_provisioned_empty || server.final_pull === "empty" || server.final_pull === "gone"),
          )
          .map((server) => server.id),
      );
      const liveServers = servers.rows.filter((row) => row.status !== "deleted");
      for (const server of liveServers) {
        let projectionAttempted = false;
        const retired = await deps.retireCloudRunner(
          server.id,
          async ({ serverId: id, projectId: pid }) => {
            projectionAttempted = true;
            const persisted = await deps.persistPulledWorkspace(id, pid, () => {
              if (projectFence.isLost()) refused("project_turn_lock");
            });
            durabilityProven = durabilityProven || persisted;
            return persisted;
          },
          () => {
            if (projectFence.isLost()) refused("project_turn_lock");
          },
        );
        if (retired.outcome === "kept") {
          const code = retired.guard === "active_session" ? "active_session_guard" : retired.guard;
          refused(code);
        }
        if (retired.outcome === "deleting") refused(CLOUD_RUNNER_REMOVAL_PENDING);
        if (retired.outcome === "deleted" && !projectionAttempted) noProjectionNeeded.add(server.id);
      }
      if (!durabilityProven) {
        for (const server of servers.rows) {
          if (noProjectionNeeded.has(server.id)) continue;
          if (server.status === "deleted" && server.final_pull === "pulled") {
            // Retrying the project-scoped projection is idempotent: it reads the
            // same final-pull host cache with allowEmpty and agent_write semantics.
            durabilityProven = await deps.persistPulledWorkspace(server.id, projectId, () => {
              if (projectFence.isLost()) refused("project_turn_lock");
            });
          }
          break;
        }
      }
      const allHistoryProvenEmpty =
        servers.rows.length > 0 && servers.rows.every((server) => noProjectionNeeded.has(server.id));
      if (!durabilityProven && !allHistoryProvenEmpty && servers.rows.length > 0) refused("final_pull");
      if (projectFence.isLost()) refused("project_turn_lock");
      const remaining = await deps.pool.query(
        `SELECT 1 FROM runtime_servers
          WHERE project_id = $1 AND provider = '${RUNTIME_PROVIDER_CLOUD_RUNNER}' AND status <> 'deleted'
          LIMIT 1`,
        [projectId],
      );
      if (remaining.rowCount) refused(CLOUD_RUNNER_REMOVAL_PENDING);
      if (projectFence.isLost()) refused("project_turn_lock");
      await revalidate(projectId, PROJECT_RUNTIME_TARGET_CLOUD_RUNNER, "vercel", expected);
      if (projectFence.isLost()) refused("project_turn_lock");
      await storeTarget(deps.pool, projectId, "vercel", expected, () => {
        if (projectFence.isLost()) refused("project_turn_lock");
      });
      return {
        projectId,
        from: PROJECT_RUNTIME_TARGET_CLOUD_RUNNER,
        to: "vercel" as const,
        filesStayedOnOldComputer: 0,
      };
    });
    if (moved === null) refused("project_turn_lock");
    return moved;
  };

  return { preview, execute };
}

export type ProjectRuntimeMove = ReturnType<typeof createProjectRuntimeMove>;
