import { join, resolve } from "node:path";
import { resolveTurnActor, type TurnRef } from "@/agent/turn-author-actor.ts";
import type { PgPool } from "@/db/pool.ts";
import { resolveFigmaToken } from "@/integrations/figma-token-resolver.ts";
import type { AgentRuntimeCapabilityConfig } from "./capabilities/runtime-config.ts";
import type { ResolvedRuntimeMcpBinding } from "./mcp-bindings.ts";

export const FIGMA_TOOL_SLUG = "figma";
export const FIGMA_TOOL_MCP_SERVER = "figma";
const FIGMA_TOOL_MCP_SCRIPT = "src/tools/mcp-figma.ts";
const FIGMA_TOOL_NAMES = [
  "mcp__figma__figma_list_frames",
  "mcp__figma__figma_get_file",
  "mcp__figma__figma_export_frame",
] as const;

const PASSTHROUGH_ENV = ["DATABASE_URL", "REDIS_URL", "FIGMA_PAT_ENC_KEY", "FIGMA_ASSET_STORE_ROOT"] as const;

interface TaskFigmaRuntimeScopeRow {
  task_id: string | null;
  team_id: string | null;
  project_id: string | null;
}

/** The turn's project and the person who sent the turn, whose Figma access the tool uses. */
type MountableFigmaRuntimeScope = TaskFigmaRuntimeScopeRow & {
  team_id: string;
  project_id: string;
  actor_user_id: string;
};

export interface AttachProjectFigmaToolOptions {
  workerRoot?: string;
  env?: Record<string, string | undefined>;
  resolveToken?: typeof resolveFigmaToken;
  bindings?: readonly ResolvedRuntimeMcpBinding[];
}

/**
 * Make the connected Figma Tool available to an agent turn.
 *
 * This adapter owns the Figma-specific binding check. The generic Agent Tool
 * resolver only supplies local connected-tool bindings; if none is for Figma,
 * this function returns the runtime config untouched before loading task scope
 * or resolving any token. When the Figma Tool is connected, it loads task scope
 * for env isolation and resolves the credential (tool OAuth → the turn
 * author's OAuth) once. The actor is the person who sent this turn, never the
 * chat's creator, so a teammate's turn cannot borrow the creator's Figma grant.
 * The MCP server below is only the internal transport used to expose the Figma
 * Tool's actions to the agent runtime.
 */
export async function attachProjectFigmaToolForTask(
  pool: PgPool,
  turn: TurnRef,
  config: AgentRuntimeCapabilityConfig,
  options: AttachProjectFigmaToolOptions = {},
): Promise<AgentRuntimeCapabilityConfig> {
  if (options.bindings && !hasFigmaToolBinding(options.bindings)) return config;

  const task = await loadTaskFigmaRuntimeScope(pool, turn.taskId);
  if (!task?.team_id || !task.project_id) return config;
  const actor = await resolveTurnActor(pool, turn);
  if (!actor) return config;
  const scope: MountableFigmaRuntimeScope = {
    ...task,
    team_id: task.team_id,
    project_id: task.project_id,
    actor_user_id: actor.userId,
  };

  const allowedTools = new Set(config.allowedTools);
  for (const tool of FIGMA_TOOL_NAMES) allowedTools.add(tool);

  const env = await buildFigmaToolEnv(pool, scope, options);
  const workerRoot = resolve(options.workerRoot ?? process.cwd());
  return {
    ...config,
    allowedTools: [...allowedTools],
    mcpServers: {
      ...(config.mcpServers ?? {}),
      [FIGMA_TOOL_MCP_SERVER]: {
        type: "stdio",
        command: "bun",
        args: ["run", join(workerRoot, FIGMA_TOOL_MCP_SCRIPT)],
        env,
        alwaysLoad: true,
      },
    },
  };
}

async function loadTaskFigmaRuntimeScope(pool: PgPool, taskId: string): Promise<TaskFigmaRuntimeScopeRow | null> {
  const result = await pool.query<TaskFigmaRuntimeScopeRow>(
    `SELECT
        t.id::text AS task_id,
        t.team_id::text,
        t.project_id::text
       FROM tasks t
      WHERE t.id = $1`,
    [taskId],
  );
  return result.rows[0] ?? null;
}

async function buildFigmaToolEnv(
  pool: PgPool,
  scope: MountableFigmaRuntimeScope,
  options: AttachProjectFigmaToolOptions,
): Promise<Record<string, string>> {
  const sourceEnv = options.env ?? process.env;
  const env: Record<string, string> = {
    FIGMA_PROJECT_ID: scope.project_id,
    FIGMA_TEAM_ID: scope.team_id,
    FIGMA_ACTOR_USER_ID: scope.actor_user_id,
  };

  for (const key of PASSTHROUGH_ENV) {
    const value = sourceEnv[key];
    if (typeof value === "string" && value.length > 0) env[key] = value;
  }

  const resolveToken = options.resolveToken ?? resolveFigmaToken;
  try {
    const credential = await resolveToken(pool, {
      teamId: scope.team_id,
      projectId: scope.project_id,
      taskId: scope.task_id,
      actorUserId: scope.actor_user_id,
    });
    if (credential?.authKind === "oauth") env.FIGMA_OAUTH_TOKEN = credential.token;
  } catch (err) {
    console.warn(
      `[figma-runtime] failed to resolve Figma token for user=${scope.actor_user_id}: ${
        err instanceof Error ? err.message : "unknown error"
      }`,
    );
  }

  return env;
}

function hasFigmaToolBinding(bindings: readonly ResolvedRuntimeMcpBinding[]): boolean {
  return bindings.some((binding) => binding.slug === FIGMA_TOOL_SLUG);
}
