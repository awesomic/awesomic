import type {
  AgentModelId,
  AgentProvider,
  AgentReasoningEffort,
  ImageModelId,
  PromptAttachment,
  SendMessageInput,
} from "@/api/agent-session";

export function buildNewTaskInitialMessageInput({
  taskId,
  body,
  provider,
  model,
  imageModel,
  reasoningEffort,
  attachments,
  skillIds = [],
  skillPlacements = [],
  appIds = [],
}: {
  taskId: string;
  body: string;
  provider: AgentProvider;
  model: AgentModelId;
  imageModel?: ImageModelId;
  reasoningEffort: AgentReasoningEffort;
  attachments: PromptAttachment[];
  skillIds?: string[];
  skillPlacements?: Array<{ skillId: string; versionId?: string; insertAt: number }>;
  appIds?: string[];
}): SendMessageInput {
  return {
    taskId,
    content: body,
    provider,
    model,
    reasoningEffort,
    ...(imageModel ? { imageModel } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(skillIds.length > 0 ? { skillIds, skillPlacements } : {}),
    ...(appIds.length > 0 ? { appIds } : {}),
  };
}
