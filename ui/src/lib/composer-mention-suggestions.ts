import {
  type AgentFusionModelChoice,
  type AgentFusionProvider,
  agentFusionModelChoices,
  agentFusionModelLabel,
} from "./agent-fusion-ui";
import type { AgentModelPickerGroup } from "./agent-model-toggles";
import { type AgentModelId, getDefaultAgentModelForProvider } from "./agent-models";

/**
 * One row of the composer "@" menu. Sections render in this order: agents (each agent row
 * followed by its model rows while it is expanded), people, projects.
 */
export type ComposerMentionSuggestion =
  | {
      type: "agent";
      key: string;
      provider: AgentFusionProvider;
      /**
       * The model the row's model button names and Right lands on: the provider default, or the
       * first offered model when toggles or the team allowlist hide the default.
       */
      defaultModel: { id: AgentModelId; label: string };
      /** The agent offers a model list to pick from. */
      hasModels: boolean;
      expanded: boolean;
    }
  | { type: "agent-model"; key: string; provider: AgentFusionProvider; model: AgentFusionModelChoice }
  | { type: "person"; key: string; id: string; name: string; email: string | null; avatarUrl: string | null }
  | { type: "project"; key: string; id: string; name: string };

export type ComposerMentionSection = "agent" | "person" | "project";

export const COMPOSER_MENTION_SECTION_LIMIT = 6;

/** Which section a row belongs to: a model row sits under its agent. */
export function composerMentionSection(suggestion: ComposerMentionSuggestion): ComposerMentionSection {
  return suggestion.type === "agent-model" ? "agent" : suggestion.type;
}

export function agentMentionKey(provider: AgentFusionProvider): string {
  return `agent-${provider}`;
}

export function agentModelMentionKey(provider: AgentFusionProvider, modelId: string): string {
  return `agent-${provider}-model-${modelId}`;
}

/** Opening or closing one agent's model list, and the row that is active afterwards. */
export interface AgentModelListChange {
  provider: AgentFusionProvider;
  open: boolean;
  activeKey: string;
}

/**
 * What Left/Right do on the active row: Right opens an agent's model list on its default
 * model (or moves onto it in an open one), Left closes it back onto the agent. Null leaves
 * the key to the text caret.
 */
export function agentModelListKeyChange(
  key: "ArrowLeft" | "ArrowRight",
  active: ComposerMentionSuggestion,
): AgentModelListChange | null {
  if (active.type === "agent-model") {
    return key === "ArrowLeft"
      ? { provider: active.provider, open: false, activeKey: agentMentionKey(active.provider) }
      : null;
  }
  if (active.type !== "agent" || !active.hasModels) return null;
  if (key === "ArrowLeft") {
    return active.expanded
      ? { provider: active.provider, open: false, activeKey: agentMentionKey(active.provider) }
      : null;
  }
  return {
    provider: active.provider,
    open: true,
    activeKey: agentModelMentionKey(active.provider, active.defaultModel.id),
  };
}

interface NamedEntity {
  id: string;
  name: string;
}

/** An agent the "@" menu offers, with the models its tag can name. */
export interface ComposerMentionAgent {
  provider: AgentFusionProvider;
  models: readonly AgentFusionModelChoice[];
  /** One of `models` whenever there are any (see the agent row's `defaultModel`). */
  defaultModel: { id: AgentModelId; label: string };
}

/** The menu's agents with the models each tag can name (see `agentFusionModelChoices`). */
export function composerMentionAgents(
  providers: readonly AgentFusionProvider[],
  pickerGroups: readonly AgentModelPickerGroup[],
): ComposerMentionAgent[] {
  return providers.map((provider) => {
    const models = agentFusionModelChoices(provider, pickerGroups);
    const offered = models.find((model) => model.isDefault) ?? models[0];
    const defaultModelId = getDefaultAgentModelForProvider(provider);
    return {
      provider,
      models,
      // A hidden default is never named or targeted: the row points at a model it lists.
      defaultModel: offered
        ? { id: offered.id, label: offered.label }
        : { id: defaultModelId, label: agentFusionModelLabel(defaultModelId) },
    };
  });
}

/**
 * Rank by how the name matches the query: whole-name prefix, then a word
 * prefix, then any substring. Ties keep the caller's order (teammate roster,
 * most-recent projects first).
 */
function matchRank(name: string, query: string): number | null {
  const haystack = name.toLowerCase();
  if (!query) return 0;
  if (haystack.startsWith(query)) return 0;
  if (haystack.split(/\s+/).some((word) => word.startsWith(query))) return 1;
  return haystack.includes(query) ? 2 : null;
}

export function filterMentionEntities<T extends NamedEntity>(
  entities: readonly T[],
  query: string,
  limit = COMPOSER_MENTION_SECTION_LIMIT,
): T[] {
  const normalized = query.trim().toLowerCase();
  return entities
    .flatMap((entity, index) => {
      if (!entity.name.trim()) return [];
      const rank = matchRank(entity.name, normalized);
      return rank === null ? [] : [{ entity, rank, index }];
    })
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .slice(0, limit)
    .map(({ entity }) => entity);
}

export function buildComposerMentionSuggestions(input: {
  agents: readonly ComposerMentionAgent[];
  /** The agent whose model list is open, if any. */
  expandedProvider: AgentFusionProvider | null;
  /** Null when the typed text is not a people/projects query (menu shows agents only). */
  query: string | null;
  people: readonly (NamedEntity & { email?: string; avatarUrl: string | null })[];
  projects: readonly NamedEntity[];
}): ComposerMentionSuggestion[] {
  const agents = input.agents.flatMap((agent): ComposerMentionSuggestion[] => {
    const expanded = agent.models.length > 0 && agent.provider === input.expandedProvider;
    const row: ComposerMentionSuggestion = {
      type: "agent",
      key: agentMentionKey(agent.provider),
      provider: agent.provider,
      defaultModel: agent.defaultModel,
      hasModels: agent.models.length > 0,
      expanded,
    };
    if (!expanded) return [row];
    return [
      row,
      ...agent.models.map(
        (model): ComposerMentionSuggestion => ({
          type: "agent-model",
          key: agentModelMentionKey(agent.provider, model.id),
          provider: agent.provider,
          model,
        }),
      ),
    ];
  });
  if (input.query === null) return agents;
  const people = filterMentionEntities(input.people, input.query).map(
    (person): ComposerMentionSuggestion => ({
      type: "person",
      key: `person-${person.id}`,
      id: person.id,
      name: person.name,
      // A member named by their email already shows it as the name.
      email: person.email && person.email !== person.name ? person.email : null,
      avatarUrl: person.avatarUrl,
    }),
  );
  const projects = filterMentionEntities(input.projects, input.query).map(
    (project): ComposerMentionSuggestion => ({
      type: "project",
      key: `project-${project.id}`,
      id: project.id,
      name: project.name,
    }),
  );
  return [...agents, ...people, ...projects];
}
