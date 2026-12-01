import type { TaskSource } from "@/marketplace/source-guard.ts";
import { ConflictError } from "@/shared/errors.ts";
import type { AgentProviderId } from "@/shared/types/events.ts";

export const AGENT_EXECUTION_PROFILES = ["task_execution", "human_briefing"] as const;
export type AgentExecutionProfile = (typeof AGENT_EXECUTION_PROFILES)[number];

export const AGENT_SESSION_PURPOSES = ["task_execution", "human_briefing"] as const;
export type AgentSessionPurpose = (typeof AGENT_SESSION_PURPOSES)[number];

/** Talent briefs are Studio-funded, text-only conversations that do not need Claude's default model. */
export const HUMAN_BRIEFING_MODEL = "claude-haiku-5-5";

/** A restricted execution profile owns its model so a client request cannot override it. */
export function modelForExecutionProfile(
  profile: AgentExecutionProfile,
  requestedModel: string | undefined,
): string | undefined {
  return profile === "human_briefing" ? HUMAN_BRIEFING_MODEL : requestedModel;
}

export class RestrictedExecutionProfileUnavailableError extends Error {
  readonly code = "RESTRICTED_EXECUTION_PROFILE_UNAVAILABLE";

  constructor(provider: AgentProviderId) {
    super(`The ${provider} provider cannot enforce the talent brief restrictions`);
    this.name = "RestrictedExecutionProfileUnavailableError";
  }
}

/** Human briefing is admitted only where a native no-write/no-network mode is enforced. */
export function assertExecutionProfileSupported(provider: AgentProviderId, profile: AgentExecutionProfile): void {
  if (profile !== "human_briefing") return;
  // Claude runs it with every built-in tool disabled on both the SDK and CLI
  // paths. The other native CLIs retain shell/web ambiguity until their exact
  // pinned runtime is canary-proven, so admission stays closed.
  if (provider !== "claude") throw new RestrictedExecutionProfileUnavailableError(provider);
}

export function assertSourcePurposeProfile(input: {
  source: TaskSource;
  purpose: AgentSessionPurpose;
  profile: AgentExecutionProfile;
}): void {
  if (input.source === "agent" && input.purpose === "task_execution" && input.profile === "task_execution") return;
  if (input.source === "human" && input.purpose === "human_briefing" && input.profile === "human_briefing") return;
  throw new ConflictError("The task source, session purpose, and execution profile do not match");
}
