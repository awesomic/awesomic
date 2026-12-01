import {
  type KeyboardEvent,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTeamModelAllowlist } from "../../hooks/use-team-model-allowlist";
import { useMentionableTeammates } from "../../hooks/use-teammates";
import {
  type AgentFusionMentionToken,
  type AgentFusionProvider,
  findAgentFusionMentionToken,
  getAgentFusionSuggestions,
  replaceAgentFusionMentionToken,
} from "../../lib/agent-fusion-ui";
import { agentModelPickerGroups, DEFAULT_AGENT_MODEL_TOGGLES } from "../../lib/agent-model-toggles";
import {
  addComposerMention,
  type ComposerMention,
  type ComposerMentionQuery,
  findComposerMentionQuery,
  pruneComposerMentions,
  replaceComposerMentionQuery,
  sanitizeChatMentionName,
  serializeComposerMentions,
} from "../../lib/chat-mentions";
import { isChatV1Enabled } from "../../lib/chat-v1";
import {
  agentMentionKey,
  agentModelListKeyChange,
  buildComposerMentionSuggestions,
  type ComposerMentionSuggestion,
  composerMentionAgents,
} from "../../lib/composer-mention-suggestions";
import { useAuthStore } from "../../stores/auth-store";
import { useProjectStore } from "../../stores/project-store";
import { useUserPreferencesStore } from "../../stores/user-preferences-store";
import { composerMentionOptionId, useComposerMentionMenuNavigation } from "./ComposerMentionMenu";
import type { PromptComposerEditorHandle } from "./PromptComposerEditor";

interface UseComposerMentionsArgs {
  value: string;
  setValue: (update: SetStateAction<string>) => void;
  editorRef: RefObject<PromptComposerEditorHandle | null>;
  /** Picked mentions, owned by the caller so they persist and reset with its draft. */
  mentions: ComposerMention[];
  setMentions: (update: SetStateAction<ComposerMention[]>) => void;
}

const NO_MENTIONS: ComposerMention[] = [];

/**
 * The composer "@" menu: Agent Fusion providers, teammates, and projects.
 *
 * The editor shows plain `@Name`; this hook remembers which names were picked
 * from the menu so `serializeMentions` can turn them into mention tokens at
 * send time. An agent row inserts a bare `@codex` / `@claude` (the provider default);
 * its model rows insert `@codex/<model-id>`, offering the same models as the composer's
 * model picker.
 */
export function useComposerMentions({ value, setValue, editorRef, mentions, setMentions }: UseComposerMentionsArgs) {
  const listboxId = useId();
  const chatV1 = useAuthStore((state) => isChatV1Enabled(state.user));
  const [agentToken, setAgentToken] = useState<AgentFusionMentionToken | null>(null);
  const [mentionQuery, setMentionQuery] = useState<ComposerMentionQuery | null>(null);
  const [expandedProvider, setExpandedProvider] = useState<AgentFusionProvider | null>(null);
  const menuOpen = agentToken !== null || mentionQuery !== null;
  const mentionsRef = useRef(mentions);
  mentionsRef.current = mentions;

  // `??` like the composer's own picker: a store without toggles yet means all enabled.
  const modelToggles = useUserPreferencesStore((state) => state.modelToggles) ?? DEFAULT_AGENT_MODEL_TOGGLES;
  const teamModelAllowlist = useTeamModelAllowlist();
  const modelPickerGroups = useMemo(
    () => agentModelPickerGroups(modelToggles, "", teamModelAllowlist),
    [modelToggles, teamModelAllowlist],
  );

  const teammates = useMentionableTeammates();
  const projects = useProjectStore((state) => state.projects);
  const projectsFetched = useProjectStore((state) => state.hasFetched);
  const fetchProjects = useProjectStore((state) => state.fetchProjects);
  useEffect(() => {
    if (mentionQuery !== null && !projectsFetched) void fetchProjects();
  }, [fetchProjects, mentionQuery, projectsFetched]);

  const suggestions = useMemo(
    () =>
      menuOpen
        ? buildComposerMentionSuggestions({
            agents: agentToken
              ? composerMentionAgents(getAgentFusionSuggestions(agentToken.query), modelPickerGroups)
              : [],
            expandedProvider,
            query: mentionQuery?.query ?? null,
            people: teammates,
            projects,
          })
        : [],
    [agentToken, expandedProvider, mentionQuery, menuOpen, modelPickerGroups, projects, teammates],
  );

  const closeMenu = useCallback(() => {
    setAgentToken(null);
    setMentionQuery(null);
    setExpandedProvider(null);
  }, []);

  // The row to make active once the opened or closed model list renders.
  const pendingActiveKeyRef = useRef<string | null>(null);

  const refreshMentionTokens = useCallback(
    (nextValue: string, cursor: number | null) => {
      const nextAgentToken = cursor === null ? null : findAgentFusionMentionToken(nextValue, cursor);
      setAgentToken(nextAgentToken);
      // A menu that closes without `closeMenu` (the tag typed away) reopens with its lists shut.
      if (nextAgentToken === null) {
        setExpandedProvider(null);
        pendingActiveKeyRef.current = null;
      }
      setMentionQuery(cursor === null ? null : findComposerMentionQuery(nextValue, cursor, mentionsRef.current));
      setMentions((current) => {
        if (current.length === 0) return current;
        const kept = pruneComposerMentions(nextValue, current);
        return kept.length === current.length ? current : kept;
      });
    },
    [setMentions],
  );

  const selectMention = useCallback(
    (suggestion: ComposerMentionSuggestion): void => {
      let next: { value: string; cursor: number } | null = null;
      if (suggestion.type === "agent") {
        if (agentToken) next = replaceAgentFusionMentionToken(value, agentToken, suggestion.provider);
      } else if (suggestion.type === "agent-model") {
        if (agentToken) {
          next = replaceAgentFusionMentionToken(value, agentToken, suggestion.provider, suggestion.model.id);
        }
      } else if (mentionQuery) {
        const name = sanitizeChatMentionName(suggestion.name);
        next = replaceComposerMentionQuery(value, mentionQuery, name);
        setMentions((current) => addComposerMention(current, { kind: suggestion.type, id: suggestion.id, name }));
      }
      closeMenu();
      if (!next) return;
      const { value: nextValue, cursor } = next;
      // Unchanged text renders nothing new, so a queued caret would wait for an unrelated edit.
      if (nextValue === value) {
        editorRef.current?.focus({ start: cursor, end: cursor });
        return;
      }
      // Queue the caret before the document changes: the editor applies it in the
      // same render that writes the new text, so fast typing never lands at the start.
      editorRef.current?.focusAfterDocumentChange({ start: cursor, end: cursor });
      setValue(nextValue);
    },
    [agentToken, closeMenu, editorRef, mentionQuery, setMentions, setValue, value],
  );

  const setModelsOpen = useCallback((provider: AgentFusionProvider, open: boolean, focusKey: string) => {
    pendingActiveKeyRef.current = focusKey;
    setExpandedProvider(open ? provider : null);
  }, []);

  const toggleModels = useCallback(
    (suggestion: Extract<ComposerMentionSuggestion, { type: "agent" }>) => {
      setModelsOpen(suggestion.provider, !suggestion.expanded, agentMentionKey(suggestion.provider));
    },
    [setModelsOpen],
  );

  const onHorizontalKey = useCallback(
    (
      key: "ArrowLeft" | "ArrowRight",
      active: ComposerMentionSuggestion,
      activateKey: (rowKey: string) => void,
    ): boolean => {
      const change = agentModelListKeyChange(key, active);
      if (!change) return false;
      // Right on an agent whose list is already open: the list stays, so move onto its model now.
      if ((change.open ? change.provider : null) === expandedProvider) {
        pendingActiveKeyRef.current = null;
        activateKey(change.activeKey);
      } else {
        setModelsOpen(change.provider, change.open, change.activeKey);
      }
      return true;
    },
    [expandedProvider, setModelsOpen],
  );

  const navigation = useComposerMentionMenuNavigation(suggestions, selectMention, {
    onHorizontalKey,
    pendingActiveKeyRef,
  });
  const openModelsProvider = suggestions.find((suggestion) => suggestion.type === "agent-model")?.provider ?? null;
  const activeSuggestion = suggestions[navigation.activeIndex];

  /** Consumes menu keys while the menu shows rows; returns true when handled. */
  const onMentionKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>): boolean => {
      if (suggestions.length === 0) return false;
      if (event.key === "Escape") {
        event.preventDefault();
        // An open model list closes first, back on its agent.
        if (openModelsProvider) setModelsOpen(openModelsProvider, false, agentMentionKey(openModelsProvider));
        else closeMenu();
        return true;
      }
      if (event.key === "Enter" && event.shiftKey) return false;
      if (!navigation.onKeyDown(event.key)) return false;
      event.preventDefault();
      return true;
    },
    [closeMenu, navigation, openModelsProvider, setModelsOpen, suggestions.length],
  );

  const serializeMentions = useCallback((text: string) => serializeComposerMentions(text, mentions), [mentions]);
  const clearMentions = useCallback(() => {
    closeMenu();
    setMentions(NO_MENTIONS);
  }, [closeMenu, setMentions]);

  return {
    chatV1,
    listboxId,
    menuOpen,
    suggestions,
    mentions,
    navigation,
    selectMention,
    toggleModels,
    refreshMentionTokens,
    closeMenu,
    onMentionKeyDown,
    serializeMentions,
    clearMentions,
    restoreMentions: setMentions,
    ariaProps:
      suggestions.length > 0 && activeSuggestion
        ? { ariaControls: listboxId, ariaActiveDescendant: composerMentionOptionId(activeSuggestion, listboxId) }
        : null,
  };
}
