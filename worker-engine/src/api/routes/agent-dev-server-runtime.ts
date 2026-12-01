import type { PgPool } from "@/db/pool.ts";
import { type ProjectRuntimeTarget, readProjectRuntimeTarget } from "@/projects/project-runtime-target.ts";
import { parseWorkspaceModelEnabled } from "@/projects/workspace-model-flag.ts";
import {
  describeUnusableDigitalOceanRuntime,
  type RunnerUnavailableReason,
  runnerUnavailableMessage,
  selectRuntimeBackendKind,
} from "@/runtime/runtime-backend-selection.ts";
import type { ActiveProjectAttachment, RuntimeServerStore } from "@/runtime/runtime-server-store.ts";
import { isRunnerRuntimeProvider } from "@/runtime/runtime-wire.ts";
import type { Logger } from "@/shared/logger.ts";

export interface AgentDevServerRuntimeResolution {
  activeRuntime: ActiveProjectAttachment | null;
  scopeMismatch: boolean;
  projectId: string | null;
  projectTarget: ProjectRuntimeTarget;
  runnerUnavailableReason: RunnerUnavailableReason | null;
  workspaceModelEnabled: boolean;
}

/** The honest not-ready copy for a project whose runner computer cannot serve the request, else null. */
export function runnerNotReadyReason(
  resolution: Pick<AgentDevServerRuntimeResolution, "runnerUnavailableReason">,
): string | null {
  return resolution.runnerUnavailableReason ? runnerUnavailableMessage(resolution.runnerUnavailableReason) : null;
}

export function createAgentDevServerRuntimeResolver(input: {
  pool: Pick<PgPool, "query">;
  runtimeServerStore?: Pick<RuntimeServerStore, "getActiveProjectAttachmentWithServer" | "getProjectRuntimeServer">;
  log: Pick<Logger, "warn">;
}) {
  async function resolveActiveRuntime(
    session: { id: string; task_id: string },
    knownProjectTarget?: ProjectRuntimeTarget,
  ): Promise<AgentDevServerRuntimeResolution> {
    const task = await input.pool.query<{
      project_id: string | null;
      team_id: string | null;
      workspace_model_enabled: unknown;
    }>(
      `SELECT t.project_id, t.team_id, p.workspace_model_enabled
         FROM tasks t
         LEFT JOIN projects p ON p.id = t.project_id
        WHERE t.id = $1`,
      [session.task_id],
    );
    const projectId = task.rows[0]?.project_id;
    const teamId = task.rows[0]?.team_id;
    const workspaceModelEnabled = parseWorkspaceModelEnabled(task.rows[0]?.workspace_model_enabled);
    const projectTarget = projectId
      ? (knownProjectTarget ?? (await readProjectRuntimeTarget(input.pool, projectId)))
      : "vercel";
    const empty: AgentDevServerRuntimeResolution = {
      activeRuntime: null,
      scopeMismatch: false,
      projectId: projectId ?? null,
      projectTarget,
      runnerUnavailableReason: null,
      workspaceModelEnabled,
    };
    if (!projectId || !teamId) return empty;
    const activeRuntime = input.runtimeServerStore
      ? await input.runtimeServerStore.getActiveProjectAttachmentWithServer(projectId)
      : null;
    const kind = selectRuntimeBackendKind({
      activeAttachment: activeRuntime,
      useVercelSandbox: false,
      projectTarget,
    });
    if (typeof kind !== "string") return { ...empty, runnerUnavailableReason: kind.reason };
    if (!isRunnerRuntimeProvider(kind) || !activeRuntime) return empty;
    if (
      activeRuntime.attachment.project_id !== projectId ||
      activeRuntime.server.project_id !== projectId ||
      activeRuntime.server.team_id !== teamId
    ) {
      input.log.warn("active runtime scope mismatch", {
        session_id: session.id,
        project_id: projectId,
        attachment_project_matches: activeRuntime.attachment.project_id === projectId,
        server_project_matches: activeRuntime.server.project_id === projectId,
        server_team_matches: activeRuntime.server.team_id === teamId,
      });
      return { ...empty, scopeMismatch: true };
    }
    return { ...empty, activeRuntime };
  }

  /**
   * Only called when resolveActiveRuntime came back empty. A committed
   * DigitalOcean server that is not active must block instead of falling back
   * to the shared worker host's cwd_path.
   */
  async function resolveUnusableDigitalOceanReason(session: { task_id: string }): Promise<string | null> {
    if (!input.runtimeServerStore) return null;
    const task = await input.pool.query<{ project_id: string | null }>(`SELECT project_id FROM tasks WHERE id = $1`, [
      session.task_id,
    ]);
    const projectId = task.rows[0]?.project_id;
    if (!projectId) return null;
    const projectRuntimeServer = await input.runtimeServerStore.getProjectRuntimeServer(projectId);
    return describeUnusableDigitalOceanRuntime(projectRuntimeServer);
  }

  return { resolveActiveRuntime, resolveUnusableDigitalOceanReason };
}
