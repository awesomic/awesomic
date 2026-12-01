import { createLogger } from "@/shared/logger.ts";
import { AgentPromptResolutionError } from "./turn-failure.ts";

const log = createLogger("agent-turn-prompt");

export const AGENT_PROMPT_RESOLUTION_EMPTY_EVENT = "agent_prompt_resolution_empty";
export const EMPTY_RESOLVED_PROMPT_ERROR = "Agent turn prompt resolved empty";

export function requireResolvedAgentPrompt(input: {
  prompt: string;
  attachmentCount: number;
  sessionId: string;
  taskId: string;
  messageId: string;
}): string {
  if (input.prompt.trim() || input.attachmentCount > 0) return input.prompt;
  log.error("agent turn prompt resolved empty", {
    event: AGENT_PROMPT_RESOLUTION_EMPTY_EVENT,
    session_id: input.sessionId,
    task_id: input.taskId,
    message_id: input.messageId,
  });
  throw new AgentPromptResolutionError(input.messageId);
}
