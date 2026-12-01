import { serializeComposerMentions } from "../../lib/chat-mentions";
import type { SelectedAgent } from "../prompt/composer-agent-chip/AgentChip";
import type { ComposerMention, MessageComposerSource } from "../prompt/composer-agent-chip/MessageComposer";
import { useAssignedMentionCandidates } from "./use-assigned-mentions";

/**
 * Chat v1 composer source for a task a person is on. A plain message is a task note
 * (people only, the agent stays out), with @mentions serialized as the old composer
 * did; task notes carry no files. Picking @agent goes to `onAgentPicked`, which hands
 * the draft to the task's agent composer.
 */
export function useTaskComposerSource({
  taskId,
  projectId,
  projectName,
  canRunAgents,
  placeholder,
  onSendNote,
  onAgentPicked,
}: {
  taskId: string;
  projectId: string | null;
  projectName: string;
  canRunAgents: boolean;
  placeholder: string;
  /** Resolves true once the note is sent. */
  onSendNote: (text: string) => Promise<boolean>;
  onAgentPicked?: ((agent: SelectedAgent, text: string, mentions: ComposerMention[]) => void) | undefined;
}): MessageComposerSource {
  const list = useAssignedMentionCandidates({ withAgents: Boolean(onAgentPicked), canRunAgents });
  return {
    key: taskId,
    placeholder,
    projectName,
    peopleOnly: false,
    candidates: async (query) => list(query),
    attachTarget: null,
    voiceProjectId: projectId,
    ...(onAgentPicked ? { onAgentPicked } : {}),
    submit: ({ text, mentions }) =>
      onSendNote(
        serializeComposerMentions(
          text,
          mentions.map((person) => ({ ...person, kind: "person" as const })),
        ).text,
      ),
  };
}
