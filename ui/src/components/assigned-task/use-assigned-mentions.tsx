import { useCallback, useId, useMemo, useState } from "react";
import type { MentionCandidate } from "../../api/chat-v1-types";
import { useTeamModelAllowlist } from "../../hooks/use-team-model-allowlist";
import { useMentionableTeammates } from "../../hooks/use-teammates";
import { agentModelPickerGroups, DEFAULT_AGENT_MODEL_TOGGLES } from "../../lib/agent-model-toggles";
import type { AgentModelId } from "../../lib/agent-models";
import { deserializeComposerMentions, serializeComposerMentions } from "../../lib/chat-mentions";
import { isChatV1Enabled } from "../../lib/chat-v1";
import { composerMentionAgents } from "../../lib/composer-mention-suggestions";
import { useAgentDraftStore } from "../../stores/agent-draft-store";
import { useAuthStore } from "../../stores/auth-store";
import { ChatMentionMenu } from "../prompt/composer-agent-chip/ChatMentionMenu";

/**
 * Who a task composer can @-mention: the viewer's teammates, and with `withAgents`
 * the team's allowed agent models (disabled for a viewer who cannot run agents).
 */
export function useAssignedMentionCandidates({
  withAgents,
  canRunAgents = true,
}: {
  withAgents: boolean;
  canRunAgents?: boolean | undefined;
}): (query: string) => MentionCandidate[] {
  const people = useMentionableTeammates();
  const allowed = useTeamModelAllowlist();
  return useCallback(
    (raw: string) => {
      const query = raw.toLowerCase();
      return [
        ...people
          .filter((person) => person.name.toLowerCase().includes(query))
          .map((person) => ({
            kind: "person" as const,
            id: person.id,
            name: person.name,
            avatarUrl: person.avatarUrl,
          })),
        ...(withAgents
          ? composerMentionAgents(
              ["claude", "codex"],
              agentModelPickerGroups(DEFAULT_AGENT_MODEL_TOGGLES, "", allowed),
            ).flatMap((agent) =>
              agent.models
                .filter((model) => `${agent.provider} ${model.label}`.toLowerCase().includes(query))
                .map((model) => ({
                  kind: "agent" as const,
                  provider: agent.provider,
                  model: model.id,
                  allowed: canRunAgents,
                  ...(!canRunAgents ? { reason: "VIEW_ONLY" } : {}),
                })),
            )
          : []),
      ];
    },
    [people, withAgents, allowed, canRunAgents],
  );
}

const AGENT_DRAFT_JOIN = "\n\n";

/**
 * Hands a task's draft to the agent composer: it opens with the words typed so far and the
 * picked model. An agent draft already there is kept, with the handed words after it.
 * Returns that earlier agent draft, so `handBackFromAgent` can undo the handoff.
 */
export function handOffToAgent(
  taskId: string,
  text: string,
  mentions: readonly { id: string; name: string }[],
  model: AgentModelId,
  onAgent: (model: AgentModelId) => void,
): string {
  const store = useAgentDraftStore.getState();
  const previous = store.readDraft(taskId);
  const handed = serializeComposerMentions(
    text.trimEnd(),
    mentions.map((person) => ({ ...person, kind: "person" as const })),
  ).text;
  store.setDraft(taskId, [previous.trimEnd(), handed].filter((part) => part.trim()).join(AGENT_DRAFT_JOIN));
  onAgent(model);
  return previous;
}

/**
 * Undoes `handOffToAgent`: the agent composer gets its earlier draft back, and the words
 * handed to it (as edited there since) return for the message composer.
 */
export function handBackFromAgent(
  taskId: string,
  previous: string,
): { text: string; mentions: { id: string; name: string }[] } {
  const store = useAgentDraftStore.getState();
  const current = store.readDraft(taskId);
  const earlier = previous.trimEnd();
  const rest = !earlier
    ? current
    : current === earlier
      ? ""
      : current.startsWith(earlier + AGENT_DRAFT_JOIN)
        ? current.slice(earlier.length + AGENT_DRAFT_JOIN.length)
        : null;
  // An edit to the earlier draft itself moves everything back, so no words are lost.
  store.setDraft(taskId, rest === null ? "" : previous);
  const handed = deserializeComposerMentions(rest ?? current);
  return { text: handed.text, mentions: handed.mentions.map(({ id, name }) => ({ id, name })) };
}

export function useAssignedMentions({
  value,
  setValue,
  onAgent,
  taskId,
  canRunAgents = true,
  projectName = "this project",
}: {
  canRunAgents?: boolean | undefined;
  projectName?: string | undefined;
  value: string;
  setValue: (text: string) => void;
  onAgent?: ((model: AgentModelId) => void) | undefined;
  taskId?: string | undefined;
}) {
  const listboxId = useId();
  const enabled = useAuthStore((state) => isChatV1Enabled(state.user));
  const list = useAssignedMentionCandidates({ withAgents: Boolean(taskId && onAgent), canRunAgents });
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [picked, setPicked] = useState<{ id: string; name: string }[]>([]);
  const match = /(?:^|\s)@([^\s@]*)$/.exec(value);
  const query = match?.[1] ?? "";
  const candidates = useMemo(() => list(query), [list, query]);
  const select = (candidate: MentionCandidate) => {
    if (!match || (candidate.kind === "agent" && !candidate.allowed)) return;
    const start = value.lastIndexOf("@");
    if (candidate.kind === "agent" && taskId && onAgent) {
      handOffToAgent(taskId, value.slice(0, start), picked, candidate.model as AgentModelId, onAgent);
    } else if (candidate.kind === "person") {
      setValue(value.slice(0, start) + `@${candidate.name} `);
      setPicked((rows) => [
        ...rows.filter((row) => row.id !== candidate.id),
        { id: candidate.id, name: candidate.name },
      ]);
    }
    setOpen(false);
  };
  return {
    ariaProps: enabled
      ? {
          role: "combobox" as const,
          "aria-autocomplete": "list" as const,
          "aria-expanded": open && !!match && candidates.length > 0,
          "aria-controls": open && match ? listboxId : undefined,
          "aria-activedescendant": open && match && candidates.length ? `${listboxId}-option-${active}` : undefined,
        }
      : {},
    onChange: (text: string) => {
      setValue(text);
      setOpen(enabled && /(?:^|\s)@[^\s@]*$/.test(text));
      setActive(0);
    },
    onKey: (key: string): boolean => {
      if (!enabled || !open) return false;
      if (key === "Escape") {
        setOpen(false);
        return true;
      }
      if (!candidates.length) return false;
      if (key === "ArrowDown" || key === "ArrowUp") {
        setActive((index) => (index + (key === "ArrowDown" ? 1 : -1) + candidates.length) % candidates.length);
        return true;
      }
      if (key === "Enter" || key === "Tab") {
        const row = candidates[active];
        if (row) select(row);
        return true;
      }
      return false;
    },
    serialize: (text: string) =>
      serializeComposerMentions(
        text,
        picked.map((person) => ({ ...person, kind: "person" as const })),
      ).text,
    node:
      enabled && open && match ? (
        <ChatMentionMenu
          listboxId={listboxId}
          candidates={candidates}
          active={active}
          onSelect={select}
          projectName={projectName}
        />
      ) : null,
  };
}
