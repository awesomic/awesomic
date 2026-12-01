import { type AgentRuntimeCapabilityConfig, loadRuntimeCapabilityConfig } from "@/agent/capabilities/runtime-config.ts";
import type { AgentSession } from "@/agent/session.ts";
import type { VideoSelectionContext } from "@/agent/video-selection-context.ts";
import type { MemoryBrokerCapability } from "@/memory/memory-turn-capability.ts";
import type { ProjectFilesTreeMode } from "@/project-files/agent-project-file-sync-contract.ts";
import type { TransferBrokerCapability } from "@/projects/transfer-turn-capability.ts";
import type { RuntimeBackendKind } from "@/runtime/runtime-wire.ts";

export const IMAGE_GEN_FALLBACK_USD = Number(process.env.IMAGE_GEN_FALLBACK_USD ?? "0.1");
export const VIDEO_GEN_FALLBACK_USD = Number(process.env.VIDEO_GEN_FALLBACK_USD ?? "1");

/**
 * Media model selections from the picker reach the App runtime as environment
 * configuration. Prompt wording never decides whether the imagegen App exists
 * and the worker does not create a second outcome contract around App calls.
 */
export async function loadImageAwareRuntimeCapabilityConfig(input: {
  session: AgentSession;
  taskId: string;
  messageId: string;
  projectId: string | null;
  projectOnDrive?: boolean;
  projectFilesTreeMode?: ProjectFilesTreeMode;
  imageModel: string | undefined;
  videoModel: string | undefined;
  videoContext: VideoSelectionContext | null;
  /** The Admin -> Infra Video Studio switch, read for this turn; absent means off. */
  videoStudioEnabled?: boolean;
  runtimeCapabilityPrompt: string;
  cursorImagegenAvailable?: boolean;
  runtimeBackendKind?: RuntimeBackendKind;
  memoryBroker?: MemoryBrokerCapability | null;
  transferBroker?: TransferBrokerCapability | null;
}): Promise<{ config: AgentRuntimeCapabilityConfig; runtimeEnv: NodeJS.ProcessEnv }> {
  const env =
    input.imageModel || input.videoModel
      ? {
          ...process.env,
          ...(input.imageModel ? { IMAGE_GEN_MODEL: input.imageModel } : {}),
          ...(input.videoModel ? { VIDEO_GEN_MODEL: input.videoModel } : {}),
        }
      : process.env;
  const config = await loadRuntimeCapabilityConfig({
    provider: input.session.provider,
    sessionId: input.session.id,
    taskId: input.taskId,
    messageId: input.messageId,
    projectId: input.projectId,
    cwdPath: input.session.cwd_path,
    projectOnDrive: input.projectOnDrive,
    projectFilesTreeMode: input.projectFilesTreeMode,
    videoContext: input.videoContext,
    videoStudioEnabled: input.videoStudioEnabled === true,
    runtimeCapabilityPrompt: input.runtimeCapabilityPrompt,
    cursorImagegenAvailable: input.cursorImagegenAvailable,
    runtimeBackendKind: input.runtimeBackendKind,
    memoryBroker: input.memoryBroker,
    transferBroker: input.transferBroker,
    env,
  });
  return { config, runtimeEnv: env };
}
