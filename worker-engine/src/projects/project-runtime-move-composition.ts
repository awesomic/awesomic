import { syncWorkspaceToProjectFiles } from "@/agent/workspace-sync.ts";
import type { PgPool } from "@/db/pool.ts";
import { lockProjectVmLifecycleExclusive } from "@/queue/project-vm-lifecycle-lock.ts";
import {
  projectTreeRuntimeTurnLockId,
  type RuntimeTurnLockClient,
  RuntimeTurnTryLockStatus,
  tryAcquireRuntimeAndProjectTurnLocks,
} from "@/queue/runtime-turn-lock.ts";
import { RUNTIME_PROVIDER_CLOUD_RUNNER } from "@/runtime/runtime-wire.ts";
import type { CloudRunnerLaneComposition } from "@/sandbox/cloud-runner/runner-lane-composition.ts";
import type { createProjectDriveRuntime } from "@/sandbox/project-drive-runtime.ts";
import { ProjectVmMoveRefreshError } from "@/sandbox/project-vm-errors.ts";
import { destroyProjectVmAfterRefresh } from "@/sandbox/project-vm-reaper.ts";
import { getRunningProjectVm } from "@/sandbox/vercel-project-vm.ts";
import {
  createProjectRuntimeMove,
  isWorkspaceSyncDurableForRuntimeMove,
  type ProjectRuntimeMove,
} from "./project-runtime-move.ts";

type ProjectRuntimeMoveDeps = Parameters<typeof createProjectRuntimeMove>[0];
type ProjectTurnFence = Parameters<Parameters<ProjectRuntimeMoveDeps["withProjectTurnLock"]>[1]>[0];
type VercelComputer = Parameters<Parameters<ProjectRuntimeMoveDeps["withVercelComputer"]>[1]>[0];

export function composeProjectRuntimeMove(input: {
  pool: PgPool;
  runtimeTurnLockPool: Parameters<typeof lockProjectVmLifecycleExclusive>[0]["pool"];
  projectDrive: ReturnType<typeof createProjectDriveRuntime>;
  cloudRunnerLane: Pick<
    CloudRunnerLaneComposition,
    "ensureProjectRuntime" | "isConfigured" | "retireProjectRunnerForMove"
  >;
}): ProjectRuntimeMove {
  const { pool: db, runtimeTurnLockPool, projectDrive, cloudRunnerLane } = input;
  return createProjectRuntimeMove({
    pool: db,
    withProjectTurnLock: async <T>(
      projectId: string,
      work: (fence: ProjectTurnFence) => Promise<T>,
    ): Promise<T | null> => {
      const locks = await tryAcquireRuntimeAndProjectTurnLocks({
        connect: async (): Promise<RuntimeTurnLockClient> =>
          (await runtimeTurnLockPool.connect()) as unknown as RuntimeTurnLockClient,
        projectServerId: projectTreeRuntimeTurnLockId(projectId),
        waitMs: 1_000,
      }).catch(() => null);
      if (!locks || locks.status !== RuntimeTurnTryLockStatus.Acquired || !locks.projectLease) return null;
      let lost = false;
      locks.projectLease.onLost?.((): void => {
        lost = true;
      });
      try {
        return await work({ isLost: (): boolean => lost });
      } finally {
        await locks.projectLease.release();
      }
    },
    withVercelComputer: async <T>(
      projectId: string,
      work: (input: VercelComputer) => Promise<T>,
    ): Promise<T | null> => {
      const lifecycle = await lockProjectVmLifecycleExclusive({
        pool: runtimeTurnLockPool,
        projectId,
        waitMs: 30_000,
      });
      if (!lifecycle) return null;
      let lost = false;
      lifecycle.onLost?.((): void => {
        lost = true;
      });
      try {
        const handle = await getRunningProjectVm(projectId);
        const emptyRefresh = {
          status: "refreshed" as const,
          complete: true,
          trashSkipped: false,
          writtenPaths: [],
          trashedPaths: [],
          stalePaths: [],
          tooLargePaths: [],
          notOnDrivePaths: [],
          conflictPaths: [],
          skippedPaths: [],
          unreadablePaths: [],
          ignoreWarnings: [],
          ignoreUsable: true,
        };
        return await work({
          retire: async (projectLockLost: () => boolean) => {
            if (!handle) {
              if (await projectDrive.isRefreshPending(projectId)) {
                throw new ProjectVmMoveRefreshError(
                  new Error("the unavailable Vercel computer still owes a Files refresh"),
                );
              }
              return emptyRefresh;
            }
            const refreshed = await destroyProjectVmAfterRefresh(
              projectId,
              handle.runtimeSessionId,
              {},
              {
                lockLost: (): boolean => lost || projectLockLost(),
                refresh: (id: string, vmHandle: Parameters<typeof projectDrive.refreshForMove>[1]) =>
                  projectDrive.refreshForMove(id, vmHandle, (): void => {
                    if (lost || projectLockLost()) throw new Error("project VM move fence was lost");
                  }),
              },
            );
            if (!refreshed) {
              throw new ProjectVmMoveRefreshError(
                new Error("the Vercel computer disappeared before its final refresh"),
              );
            }
            return refreshed;
          },
          isLost: (): boolean => lost,
        });
      } finally {
        await lifecycle.release();
      }
    },
    ensureCloudRunner: cloudRunnerLane.ensureProjectRuntime,
    isCloudRunnerConfigured: cloudRunnerLane.isConfigured,
    retireCloudRunner: cloudRunnerLane.retireProjectRunnerForMove,
    persistPulledWorkspace: async (
      serverId: string,
      projectId: string,
      assertProjectTurnLockHeld: () => void,
    ): Promise<boolean> => {
      const latest = await db.query<{ task_id: string; session_id: string; cwd_path: string }>(
        `SELECT t.id AS task_id, s.id AS session_id, s.cwd_path
           FROM agent_sessions s JOIN tasks t ON t.id = s.task_id
          WHERE t.project_id = $1
          ORDER BY s.updated_at DESC, s.created_at DESC LIMIT 1`,
        [projectId],
      );
      const row = latest.rows[0];
      if (!row) {
        const neverRan = await db.query(
          `SELECT 1 FROM runtime_servers rs
            WHERE rs.id = $1 AND rs.project_id = $2 AND rs.provider = '${RUNTIME_PROVIDER_CLOUD_RUNNER}'
              AND NOT EXISTS (
                SELECT 1 FROM agent_sessions s JOIN tasks t ON t.id = s.task_id WHERE t.project_id = $2
              )`,
          [serverId, projectId],
        );
        return neverRan.rowCount === 1;
      }
      const sync = await syncWorkspaceToProjectFiles(db, {
        taskId: row.task_id,
        sessionId: row.session_id,
        cwdPath: row.cwd_path,
        sourceKind: "agent_write",
        allowEmpty: true,
        assertSaveFence: assertProjectTurnLockHeld,
      });
      return isWorkspaceSyncDurableForRuntimeMove(sync, projectId);
    },
  });
}
