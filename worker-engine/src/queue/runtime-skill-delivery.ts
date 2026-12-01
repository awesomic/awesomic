import type { AgentRuntimeCapabilityConfig } from "@/agent/capabilities/runtime-config.ts";
import {
  materializeAvailableRuntimeManualSkills,
  materializeRuntimeManualSkills,
  SavedSkillCatalogHostCleanupError,
} from "@/agent/runtime-manual-skill-materialization.ts";
import { type ResolvedRuntimeSkillState, recordResolvedSkillUsage } from "@/agent/skill-bindings.ts";
import type { PgPool } from "@/db/pool.ts";
import type { Logger } from "@/shared/logger.ts";

interface RuntimeSkillDeliveryInput {
  pool: PgPool;
  baseConfig: AgentRuntimeCapabilityConfig;
  cwdPath: string;
  taskId: string;
  sessionId: string;
  messageId: string;
  chatContextRoot?: string | null;
  skillState: ResolvedRuntimeSkillState;
  logger: Pick<Logger, "warn">;
  availableSavedSkillCatalogMaterializer?: typeof materializeAvailableRuntimeManualSkills;
  dependencies?: {
    materializeSelected?: typeof materializeRuntimeManualSkills;
    recordUsage?: typeof recordResolvedSkillUsage;
  };
}

/** Materialize actor-authorized Skills, record usage, and build the runtime config consumed by the worker. */
export async function deliverRuntimeSkills(input: RuntimeSkillDeliveryInput): Promise<AgentRuntimeCapabilityConfig> {
  const materializeSelected = input.dependencies?.materializeSelected ?? materializeRuntimeManualSkills;
  await materializeSelected({
    pool: input.pool,
    cwdPath: input.cwdPath,
    taskId: input.taskId,
    messageId: input.messageId,
    chatContextRoot: input.chatContextRoot,
    bindings: input.skillState.bindings,
  });

  let savedSkillCatalogStatus: AgentRuntimeCapabilityConfig["savedSkillCatalogStatus"] = "unavailable";
  try {
    const materializeAvailable =
      input.availableSavedSkillCatalogMaterializer ?? materializeAvailableRuntimeManualSkills;
    savedSkillCatalogStatus = (
      await materializeAvailable({
        pool: input.pool,
        cwdPath: input.cwdPath,
        taskId: input.taskId,
        sessionId: input.sessionId,
        messageId: input.messageId,
        chatContextRoot: input.chatContextRoot,
      })
    ).status;
  } catch (error) {
    if (error instanceof SavedSkillCatalogHostCleanupError) throw error;
    input.logger.warn("available saved skill catalog materialization failed", {
      session_id: input.sessionId,
      task_id: input.taskId,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  const runtimeSkills = [...input.skillState.skills];
  try {
    const recordUsage = input.dependencies?.recordUsage ?? recordResolvedSkillUsage;
    await recordUsage(input.pool, {
      taskId: input.taskId,
      sessionId: input.sessionId,
      bindings: input.skillState.bindings,
      runtimeSkills,
      teamId: input.skillState.teamId,
      userId: input.skillState.userId,
    });
  } catch (error) {
    input.logger.warn("failed to record skill usage", {
      session_id: input.sessionId,
      task_id: input.taskId,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  return {
    ...input.baseConfig,
    ...(runtimeSkills.length > 0 ? { skills: runtimeSkills } : {}),
    savedSkillCatalogStatus,
  };
}
