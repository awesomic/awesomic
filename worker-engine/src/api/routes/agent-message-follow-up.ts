import type { PromptSkillBindingSnapshot } from "@/agent/prompt-skill-bindings.ts";
import { type AgentSession, agentSessionStopGeneration } from "@/agent/session.ts";
import { ValidationError } from "@/shared/index.ts";

/**
 * Queue-payload fields for a follow-up sent while the chat's turn is still
 * running. The worker persists that message later, so everything it needs is
 * decided here, at accept time:
 * - the exact skill versions it runs with (team chats only);
 * - the session's Stop count. A Stop pressed after this moment cancels the
 *   follow-up; one pressed before it (the turn ahead is still unwinding) does
 *   not, so a message sent right after Stop runs once that turn settles.
 */
export function queuedFollowUpFields(input: {
  session: Pick<AgentSession, "provider_options">;
  teamId: string | null;
  userId: string;
  promptSkills: readonly { id: string; latest_version_id: string | null }[];
}): { queuedUserSkillBindings: PromptSkillBindingSnapshot[]; acceptedAtStopGeneration: number } {
  const { teamId } = input;
  if (input.promptSkills.length > 0 && !teamId) throw new ValidationError("skills can only be used in team chats");
  const queuedUserSkillBindings = teamId
    ? input.promptSkills.map((skill) => ({
        skillId: skill.id,
        versionId: skill.latest_version_id,
        teamId,
        userId: input.userId,
      }))
    : [];
  return { queuedUserSkillBindings, acceptedAtStopGeneration: agentSessionStopGeneration(input.session) };
}
