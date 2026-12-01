import type { AgentProvider } from "@/api/agent-session";
import {
  AGENT_MODEL_OPTIONS,
  AGENT_PROVIDERS,
  type AgentModelId,
  type AgentModelOption,
  getAgentProviderForModel,
  getDefaultAgentModelForProvider,
  RETIRED_MODEL_SUCCESSORS,
} from "./agent-models";
import catalog from "./generated/model-catalog.json";
import { isModelAllowedByTeam, type TeamModelAllowlist } from "./team-model-allowlist";

/**
 * Per-user visibility toggles for the agent model picker. A model is enabled
 * when its provider flag AND its own flag are not false — a missing key means
 * enabled, so catalog additions are never hidden by stale persisted records.
 * Toggles are a picker-visibility preference, not an authorization boundary:
 * the backend independently distinguishes new selectable models from
 * replay-only catalog rows.
 */
export interface AgentModelToggles {
  providers: Record<AgentProvider, boolean>;
  models: Partial<Record<AgentModelId, boolean>>;
}

export const DEFAULT_AGENT_MODEL_TOGGLES: AgentModelToggles = {
  providers: { claude: true, codex: true, opencode: true, cursor: true },
  models: {},
};

export function isAgentModelEnabled(toggles: AgentModelToggles, modelId: string): boolean {
  const option = AGENT_MODEL_OPTIONS.find((candidate) => candidate.id === modelId);
  // Unknown ids (legacy sessions, future models) are never hidden.
  if (!option) return true;
  return toggles.providers[option.provider] !== false && toggles.models[option.id] !== false;
}

export function enabledAgentModelOptions(toggles: AgentModelToggles): AgentModelOption[] {
  return AGENT_MODEL_OPTIONS.filter((option) => isAgentModelEnabled(toggles, option.id));
}

export function hasEnabledAgentModel(toggles: AgentModelToggles): boolean {
  return AGENT_MODEL_OPTIONS.some((option) => isAgentModelEnabled(toggles, option.id));
}

export function togglesWithProvider(
  toggles: AgentModelToggles,
  provider: AgentProvider,
  enabled: boolean,
): AgentModelToggles {
  return { ...toggles, providers: { ...toggles.providers, [provider]: enabled } };
}

export function togglesWithModel(
  toggles: AgentModelToggles,
  modelId: AgentModelId,
  enabled: boolean,
): AgentModelToggles {
  return { ...toggles, models: { ...toggles.models, [modelId]: enabled } };
}

export interface AgentModelPickerRow {
  option: AgentModelOption;
  /** Selected model kept visible although toggled off in settings. */
  hiddenSelected: boolean;
  /** Shown but not runnable on the free trial: greyed, tagged "Paid plans", opens the plans page. */
  locked: boolean;
}

export interface AgentModelPickerGroup {
  provider: AgentProvider;
  rows: AgentModelPickerRow[];
}

/**
 * Picker groups: enabled options grouped by provider, in catalog order, with
 * empty groups dropped. A selected-but-disabled model (grandfathered per-task
 * override or session model) stays visible as a pinned row so the open menu
 * always shows what is selected.
 *
 * `teamAllowlist` removes models the team's owner forbids, so a person is not
 * offered a model whose turn the server would refuse. It is a different
 * mechanism from `toggles` and must not be folded into it: toggles are this
 * user's own visibility preference, the allowlist is team policy. Neither is
 * an authorization boundary — see `team-model-allowlist.ts`.
 *
 * A model the team forbids is dropped even when it is selected, unlike a
 * toggled-off one: a pinned row there would invite the person to keep a
 * selection that cannot run.
 *
 * `trialModels` is the free trial's list (`trial-model-policy.ts`). Unlike the
 * allowlist it keeps every other model, marked `locked`, so a trial user sees
 * what the paid plans run.
 */
export function agentModelPickerGroups(
  toggles: AgentModelToggles,
  selectedModelId: string,
  teamAllowlist: TeamModelAllowlist = null,
  trialModels: readonly string[] | null = null,
): AgentModelPickerGroup[] {
  const build = (active: AgentModelToggles): AgentModelPickerGroup[] =>
    AGENT_PROVIDERS.map(({ id: provider }) => {
      const rows: AgentModelPickerRow[] = [];
      for (const option of AGENT_MODEL_OPTIONS) {
        if (option.provider !== provider) continue;
        if (!isModelAllowedByTeam(teamAllowlist, option.id)) continue;
        const locked = trialModels !== null && !trialModels.includes(option.id);
        if (isAgentModelEnabled(active, option.id)) {
          rows.push({ option, hiddenSelected: false, locked });
        } else if (option.id === selectedModelId) {
          rows.push({ option, hiddenSelected: true, locked });
        }
      }
      return { provider, rows };
    }).filter((group) => group.rows.length > 0);

  const groups = build(toggles);
  if (groups.length > 0) return groups;
  // The user's own toggles and the team's allowlist can cover disjoint parts of
  // the catalog, which would leave a picker with nothing in it. The team decides
  // what may run at all, so the personal visibility preference is what yields —
  // the same repair `normalizeAgentModelToggles` makes for an all-disabled state.
  return build(DEFAULT_AGENT_MODEL_TOGGLES);
}

/**
 * Preferred model if enabled, else its provider default, else another enabled
 * provider's default, else the first enabled option. Provider defaults come
 * before catalog order so a fallback never lands on a premium model (Fable
 * sits first in the Claude group).
 */
export function resolveEnabledAgentModel(toggles: AgentModelToggles, preferred: AgentModelId): AgentModelId {
  if (isAgentModelEnabled(toggles, preferred)) return preferred;
  const preferredProvider = getAgentProviderForModel(preferred);
  const providers: AgentProvider[] = [
    preferredProvider,
    ...AGENT_PROVIDERS.map((entry) => entry.id).filter((id) => id !== preferredProvider),
  ];
  for (const provider of providers) {
    const providerDefault = getDefaultAgentModelForProvider(provider);
    if (isAgentModelEnabled(toggles, providerDefault)) return providerDefault;
  }
  const enabled = enabledAgentModelOptions(toggles);
  return (enabled.find((option) => !option.expensive) ?? enabled[0])?.id ?? preferred;
}

/**
 * Mirror of the worker's `isSupersededRetirement` over the catalog's
 * `sequentialRetirements`: of a sequential pair (Fable 5 → Fable 5.1) only one
 * saved entry speaks for the person — the later id's when it was saved,
 * otherwise the earlier one's.
 */
function isSupersededRetirement(retiredId: string, savedModels: Record<string, unknown>): boolean {
  const pairs: Readonly<Record<string, string>> = catalog.sequentialRetirements;
  const later = pairs[retiredId];
  if (later !== undefined) return Object.hasOwn(savedModels, later);
  const replacedEarlier = Object.values(pairs).includes(retiredId);
  return replacedEarlier && !Object.hasOwn(savedModels, retiredId);
}

/**
 * Parse persisted toggles at the boundary: rebuild over the current catalog
 * (stale ids dropped, absent ids enabled), coerce non-boolean flags to
 * enabled, and repair an all-disabled state back to all-enabled instead of
 * letting an empty picker reach render.
 */
export function normalizeAgentModelToggles(raw: unknown): AgentModelToggles {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return DEFAULT_AGENT_MODEL_TOGGLES;
  const source = raw as { providers?: unknown; models?: unknown };
  const rawProviders =
    source.providers && typeof source.providers === "object" ? (source.providers as Record<string, unknown>) : {};
  const rawModels =
    source.models && typeof source.models === "object" ? (source.models as Record<string, unknown>) : {};

  const providers: Record<AgentProvider, boolean> = {
    claude: rawProviders.claude !== false,
    codex: rawProviders.codex !== false,
    opencode: rawProviders.opencode !== false,
    cursor: rawProviders.cursor !== false,
  };
  // Only explicit disables are kept: `{}` stays the single canonical
  // all-enabled shape and stale ids from removed models are dropped.
  const models: Partial<Record<AgentModelId, boolean>> = {};
  for (const option of AGENT_MODEL_OPTIONS) {
    // A person who switched a retired row off keeps its successor off. When
    // several retired rows share a successor (GPT-5.5 and GPT-5.6 Sol → GPT-6.1
    // Sol), it stays visible while any of them was still on. A row that only
    // ever followed another predecessor (Fable 5 → Fable 5.1 → Fable 5.2) was
    // never on screen beside it, so its missing entry says nothing.
    const predecessors = [...RETIRED_MODEL_SUCCESSORS].filter(
      ([retiredId, successor]) => successor === option.id && !isSupersededRetirement(retiredId, rawModels),
    );
    const legacyDisabled =
      predecessors.length > 0 && predecessors.every(([retiredId]) => rawModels[retiredId] === false);
    if (rawModels[option.id] === false || legacyDisabled) models[option.id] = false;
  }

  const normalized: AgentModelToggles = { providers, models };
  return hasEnabledAgentModel(normalized) ? normalized : DEFAULT_AGENT_MODEL_TOGGLES;
}
