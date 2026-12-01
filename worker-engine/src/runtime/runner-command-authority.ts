import type { PgPool } from "@/db/pool.ts";
import { CLOUD_RUNNER_RETIRE_REQUESTED_AT_KEY } from "./provider-auth-runtime-retirement.ts";
import type { RunnerFilesystemPolicyAuthority } from "./runner-filesystem-policy.ts";
import { isRunnerRuntimeProvider, RUNTIME_PROVIDER_CLOUD_RUNNER } from "./runtime-wire.ts";

interface RunnerCommandAuthorityRow {
  project_id: string;
  task_id: string;
  workspace_model_enabled: boolean;
  session_id: string;
  context_slug: string | null;
  auth_materialization_generations: string[];
  runtime_provider: string;
}

export async function resolveRunnerCommandAuthority(
  pool: PgPool,
  input: { serverId: string; projectId: string | null; sessionId: string | null },
): Promise<RunnerFilesystemPolicyAuthority | null> {
  if (!input.projectId || !input.sessionId) return null;
  const { rows } = await pool.query<RunnerCommandAuthorityRow>(
    `SELECT tasks.project_id,
            tasks.id AS task_id,
            projects.workspace_model_enabled,
            sessions.id AS session_id,
            contexts.slug AS context_slug,
            runtime.provider AS runtime_provider,
            COALESCE(
              ARRAY_AGG(DISTINCT selections.materialization_generation::text)
                FILTER (WHERE selections.materialization_generation IS NOT NULL),
              '{}'::text[]
            ) AS auth_materialization_generations
       FROM agent_sessions sessions
       JOIN tasks ON tasks.id = sessions.task_id
       JOIN projects ON projects.id = tasks.project_id
       JOIN runtime_servers runtime
         ON runtime.id = $3::uuid
        AND runtime.status = 'active'
        AND NOT (runtime.provider = '${RUNTIME_PROVIDER_CLOUD_RUNNER}' AND runtime.provider_metadata ? $4)
       LEFT JOIN task_chat_contexts contexts ON contexts.task_id = tasks.id
       LEFT JOIN provider_auth_selections selections
        ON selections.agent_session_id = sessions.id
        AND selections.materialization_runtime_server_id = $3::text
        AND selections.materialization_started_at IS NOT NULL
        AND selections.materialization_expires_at > NOW()
      WHERE sessions.id = $1
        -- awaiting_user: a question commits it before its owning turn has followed its
        -- output, pulled its files and cleaned up on the runner (session-terminal.ts);
        -- without it the turn's own RPCs are refused and it ends in error.
        -- queued: the user answered while that turn still unwinds; the answer queues
        -- the resume behind it, so refusing the turn now would strand both.
        AND sessions.status IN ('running', 'awaiting_user', 'queued')
        AND tasks.project_id = $2
      GROUP BY tasks.project_id, tasks.id, projects.workspace_model_enabled, sessions.id, contexts.slug,
               runtime.provider`,
    [input.sessionId, input.projectId, input.serverId, CLOUD_RUNNER_RETIRE_REQUESTED_AT_KEY],
  );
  const row = rows[0];
  // Authority comes from the server row, never from the selection's materialization label.
  if (!row || !isRunnerRuntimeProvider(row.runtime_provider)) return null;
  return {
    projectId: row.project_id,
    taskId: row.task_id,
    workspaceModelEnabled: row.workspace_model_enabled,
    sessionId: row.session_id,
    contextSlug: row.context_slug,
    authMaterializationGenerations: [...row.auth_materialization_generations].sort(),
  };
}
