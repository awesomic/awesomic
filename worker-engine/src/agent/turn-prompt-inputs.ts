import type { PromptAttachment } from "@/agent/prompt-attachments.ts";
import {
  type AgentUserProfileContext,
  type AgentUserProfileLookup,
  resolveAgentUserProfileContextForTurn,
} from "@/agent/user-profile-context.ts";

export interface QueuedTurnPrompt {
  text: string;
  attachments: PromptAttachment[];
}

export interface ResolvedTurnPromptInputs {
  unresolvedPrompt: string;
  promptAttachments: PromptAttachment[];
  userProfileContext: AgentUserProfileContext | null;
}

/** Resolve current-turn prompt inputs while preserving prompt-first failure ordering. */
export async function resolveTurnPromptInputs<T extends AgentUserProfileLookup>(input: {
  payload: T;
  queuedPrompt: QueuedTurnPrompt | null;
  serverPrompt: string | null;
  resolvePrompt: (payload: T) => Promise<string>;
  resolvePromptAttachments?: (payload: T) => Promise<PromptAttachment[]>;
  resolvePromptUserProfile?: (payload: T) => Promise<AgentUserProfileContext | null>;
}): Promise<ResolvedTurnPromptInputs> {
  const promptPromise = input.queuedPrompt
    ? Promise.resolve(input.queuedPrompt.text)
    : input.serverPrompt
      ? Promise.resolve(input.serverPrompt)
      : input.resolvePrompt(input.payload);
  const attachmentsPromise = input.queuedPrompt
    ? (input.resolvePromptAttachments?.(input.payload) ?? Promise.resolve(input.queuedPrompt.attachments))
    : input.serverPrompt
      ? Promise.resolve([])
      : (input.resolvePromptAttachments?.(input.payload) ?? Promise.resolve([]));
  const profilePromise = resolveAgentUserProfileContextForTurn(
    input.resolvePromptUserProfile,
    input.payload,
    Boolean(input.serverPrompt),
  );
  void promptPromise.catch(() => undefined);
  void attachmentsPromise.catch(() => undefined);
  const unresolvedPrompt = await promptPromise;
  const promptAttachments = await attachmentsPromise;
  const userProfileContext = await profilePromise;
  return { unresolvedPrompt, promptAttachments, userProfileContext };
}
