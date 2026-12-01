import type { AgentProvider } from "@/api/agent-session";
import { CURSOR_MODELS_OFFERED, OPENCODE_MODELS_OFFERED } from "@/lib/hosted-surfaces";
import type { ModelHint } from "@/lib/model-hints";
import { isNativeShell } from "@/lib/runtime-platform";
import catalog from "./generated/model-catalog.json";

export type { AgentProvider };

export type AgentReasoningEffort = "low" | "medium" | "high" | "xhigh";

export interface ModelDef {
  id: AgentModelId;
  name: string;
  provider: AgentProvider;
  group: "Codex" | "OpenCode" | "Claude Code" | "Cursor";
  supportsReasoning: boolean;
  maxContextTokens: number;
  /** Studio-fixed effort policy that UI and request boundaries enforce instead of exposing other choices. */
  fixedReasoningEffort?: AgentReasoningEffort;
}

export interface ReasoningLevelDef {
  id: AgentReasoningEffort;
  name: string;
  label: string;
  description: string;
  effort: AgentReasoningEffort;
  bars: 1 | 2 | 3 | 4;
}

export interface AgentModelOption {
  id: AgentModelId;
  label: string;
  provider: AgentProvider;
  shortcut: string;
  /** Premium-priced model — fallback logic avoids choosing it implicitly. */
  expensive?: boolean;
  /** Short user-facing price context shown in model availability settings. */
  priceNote?: string;
  /** Plain-language guidance shown as tags on the agent-settings model list. */
  hint: ModelHint;
}

export const KIMI_K3_MODEL_ID = "moonshotai/kimi-k3";

/** Every picker model Studio knows, offered or not; ids and types derive from it. */
const AGENT_MODEL_CATALOG = [
  {
    id: "gpt-6.1-sol",
    label: "GPT-6.1 Sol",
    provider: "codex",
    shortcut: "1",
    hint: {
      archetype: "top-tier",
      cost: "mid",
      bestFor: "near-Astra smarts at a low price",
      intelligence: "Top",
      speed: "Medium",
    },
  },
  {
    id: "gpt-6-astra",
    label: "GPT-6 Astra",
    provider: "codex",
    shortcut: "8",
    expensive: true,
    // Price copy mirrors worker-engine/src/monitoring/pricing-table.ts.
    priceNote: "$10/$50 per MTok — about 5× GPT-6.1 Sol",
    hint: {
      archetype: "top-tier",
      cost: "high",
      bestFor: "hardest coding and computer-use work",
      intelligence: "Top",
      speed: "Slower",
    },
  },
  {
    id: "gpt-6.1-terra",
    label: "GPT-6.1 Terra",
    provider: "codex",
    shortcut: "0",
    hint: {
      archetype: "balanced",
      cost: "mid",
      bestFor: "the steady Codex default",
      intelligence: "High",
      speed: "Medium",
    },
  },
  {
    id: "gpt-6-luna",
    label: "GPT-6 Luna",
    provider: "codex",
    shortcut: "-",
    hint: {
      archetype: "fast-cheap",
      cost: "low",
      bestFor: "fast, simple everyday tasks",
      intelligence: "Good",
      speed: "Fast",
    },
  },
  {
    id: KIMI_K3_MODEL_ID,
    label: "Kimi K3",
    provider: "opencode",
    shortcut: "=",
    hint: {
      archetype: "value",
      cost: "mid",
      bestFor: "long-context coding across large repos",
      intelligence: "High",
      speed: "Slower",
    },
  },
  {
    id: "z-ai/glm-5.3",
    label: "GLM 5.3",
    provider: "opencode",
    shortcut: "3",
    hint: {
      archetype: "value",
      cost: "low",
      bestFor: "cheap large-repo coding",
      intelligence: "High",
      speed: "Medium",
    },
  },
  {
    id: "claude-fable-5-2",
    label: "Fable 5.2",
    provider: "claude",
    shortcut: "4",
    expensive: true,
    // Price copy mirrors worker-engine/src/monitoring/pricing-table.ts.
    priceNote: "$8/$40 per MTok — about 2× Opus",
    hint: {
      archetype: "top-tier",
      cost: "high",
      bestFor: "hardest long-horizon work",
      intelligence: "Top",
      speed: "Slower",
    },
  },
  {
    id: "claude-opus-5-5",
    label: "Opus 5.5",
    provider: "claude",
    shortcut: "5",
    hint: {
      archetype: "top-tier",
      cost: "high",
      bestFor: "complex code and pro work",
      intelligence: "Top",
      speed: "Medium",
    },
  },
  {
    id: "claude-sonnet-5-5",
    label: "Sonnet 5.5",
    provider: "claude",
    shortcut: "6",
    hint: {
      archetype: "balanced",
      cost: "mid",
      bestFor: "the everyday sweet spot",
      intelligence: "High",
      speed: "Fast",
    },
  },
  {
    id: "claude-haiku-5-5",
    label: "Haiku 5.5",
    provider: "claude",
    shortcut: "7",
    hint: {
      archetype: "fast-cheap",
      cost: "low",
      bestFor: "fast, high-volume tasks",
      intelligence: "Good",
      speed: "Fast",
    },
  },
  // Cursor-exclusive models — no native provider fallback.
  {
    id: "cursor/gemini-3.8-flash-high",
    label: "Gemini 3.8 Flash",
    provider: "cursor",
    shortcut: "",
    hint: {
      archetype: "fast-cheap",
      cost: "low",
      bestFor: "fast drafts and high volume",
      intelligence: "Good",
      speed: "Fast",
    },
  },
  {
    id: "cursor/gemini-3.1-pro",
    label: "Gemini 3.1 Pro",
    provider: "cursor",
    shortcut: "",
    hint: {
      archetype: "balanced",
      cost: "mid",
      bestFor: "strong reasoning from Google",
      intelligence: "High",
      speed: "Medium",
    },
  },
  {
    id: "cursor/cursor-grok-4.6-high",
    label: "Grok 4.6",
    provider: "cursor",
    shortcut: "",
    hint: {
      archetype: "top-tier",
      cost: "high",
      bestFor: "xAI flagship for hard tasks",
      intelligence: "Top",
      speed: "Medium",
    },
  },
  {
    id: "cursor/grok-4.7-high",
    label: "Grok 4.7",
    provider: "cursor",
    shortcut: "",
    hint: {
      archetype: "top-tier",
      cost: "high",
      bestFor: "newest xAI model for hard tasks",
      intelligence: "Top",
      speed: "Medium",
    },
  },
  {
    id: "cursor/glm-5.2-max",
    label: "GLM 5.2 Max",
    provider: "cursor",
    shortcut: "",
    hint: {
      archetype: "value",
      cost: "low",
      bestFor: "max-effort GLM coding",
      intelligence: "High",
      speed: "Slower",
    },
  },
] as const;

export type AgentModelId = (typeof AGENT_MODEL_CATALOG)[number]["id"];
export type ModelId = AgentModelId;
export type ReasoningLevel = AgentReasoningEffort;

/** Cursor runtime ids produced by worker-engine/src/agent/providers/cursor/model-map.ts → picker ids.
 *  Routed models map back to their native picker id; cursor-exclusive models map to themselves. */
const CURSOR_RUNTIME_MODEL_ALIASES: Readonly<Record<string, AgentModelId>> = {
  "cursor/claude-opus-4-8-high": "claude-opus-5-5",
  "cursor/claude-opus-5-high": "claude-opus-5-5",
  "cursor/claude-fable-5-high": "claude-fable-5-2",
  "cursor/claude-sonnet-5-high": "claude-sonnet-5-5",
  "cursor/gpt-5.5-high": "gpt-6.1-sol",
  "cursor/gpt-5.6-sol-high": "gpt-6.1-sol",
  "cursor/gpt-5.6-terra-high": "gpt-6.1-terra",
  "cursor/gpt-5.6-luna-high": "gpt-6-luna",
  "cursor/gpt-5.3-codex": "gpt-6-luna",
  "cursor/glm-5.2-high": "z-ai/glm-5.3",
  "cursor/kimi-k3-high": "moonshotai/kimi-k3",
};

/**
 * Which providers this edition offers models of. Cursor's run only on
 * Awesomic's cloud runtime and OpenCode's need the `opencode` CLI only
 * Awesomic's runtimes ship, so an edition without them (`hosted-surfaces.ts`)
 * leaves them out of every picker and model setting. Every provider is named,
 * so a new one has to be decided here.
 */
const PROVIDER_OFFERED: Readonly<Record<AgentProvider, boolean>> = {
  codex: true,
  opencode: OPENCODE_MODELS_OFFERED,
  claude: true,
  cursor: CURSOR_MODELS_OFFERED,
};

export function isAgentProviderOffered(provider: AgentProvider): boolean {
  return PROVIDER_OFFERED[provider];
}

function offeredOnly<T extends { provider: AgentProvider }>(rows: readonly T[]): readonly [T, ...T[]] {
  const [first, ...rest] = rows.filter((row) => isAgentProviderOffered(row.provider));
  if (!first) throw new Error("agent model registry is empty");
  return [first, ...rest];
}

/** The models this edition offers, in picker order. */
export const AGENT_MODEL_OPTIONS = offeredOnly(AGENT_MODEL_CATALOG);

const PROVIDER_LABELS: ReadonlyArray<{ id: AgentProvider; label: string }> = [
  { id: "codex", label: "Codex" },
  { id: "opencode", label: "OpenCode" },
  { id: "claude", label: "Claude Code" },
  { id: "cursor", label: "Cursor" },
];

/** Canonical provider order + labels — pickers, settings groups, and fallback resolution all derive from this. */
export const AGENT_PROVIDERS: ReadonlyArray<{ id: AgentProvider; label: string }> = PROVIDER_LABELS.filter((entry) =>
  isAgentProviderOffered(entry.id),
);

export function getAgentProviderLabel(provider: AgentProvider): string {
  return PROVIDER_LABELS.find((entry) => entry.id === provider)?.label ?? provider;
}

export const AGENT_MODEL_IDS = AGENT_MODEL_OPTIONS.map((model) => model.id) as [AgentModelId, ...AgentModelId[]];

/** Retired picker id → the selectable id that replaced it. Owned by the worker catalog's `successor`. */
export const RETIRED_MODEL_SUCCESSORS: ReadonlyMap<string, AgentModelId> = new Map(
  catalog.models.flatMap((model) =>
    model.successor && AGENT_MODEL_IDS.includes(model.successor as AgentModelId)
      ? [[model.id, model.successor as AgentModelId] as const]
      : [],
  ),
);
export const AGENT_REASONING_EFFORTS = ["low", "medium", "high", "xhigh"] as const;

/**
 * Display and reasoning facts per model, for the providers this edition offers only (like
 * `AGENT_MODEL_OPTIONS`): every lookup through it — the Explore agent page, `getModel`, `isModelId` —
 * resolves no model the edition cannot run.
 */
export const MODELS: readonly ModelDef[] = offeredOnly<ModelDef>([
  {
    id: "gpt-6.1-sol",
    name: "GPT-6.1 Sol",
    provider: "codex",
    group: "Codex",
    supportsReasoning: true,
    maxContextTokens: 1_050_000,
  },
  {
    id: "gpt-6-astra",
    name: "GPT-6 Astra",
    provider: "codex",
    group: "Codex",
    supportsReasoning: true,
    maxContextTokens: 1_050_000,
  },
  {
    id: "gpt-6.1-terra",
    name: "GPT-6.1 Terra",
    provider: "codex",
    group: "Codex",
    supportsReasoning: true,
    maxContextTokens: 1_050_000,
  },
  {
    id: "gpt-6-luna",
    name: "GPT-6 Luna",
    provider: "codex",
    group: "Codex",
    supportsReasoning: true,
    maxContextTokens: 1_050_000,
  },
  {
    id: "z-ai/glm-5.3",
    name: "GLM 5.3",
    provider: "opencode",
    group: "OpenCode",
    supportsReasoning: true,
    maxContextTokens: 1_048_576,
  },
  {
    id: KIMI_K3_MODEL_ID,
    name: "Kimi K3",
    provider: "opencode",
    group: "OpenCode",
    // Studio intentionally keeps Kimi K3 at OpenRouter's default max effort.
    supportsReasoning: true,
    maxContextTokens: 1_048_576,
    fixedReasoningEffort: "xhigh",
  },
  {
    id: "claude-fable-5-2",
    name: "Fable 5.2",
    provider: "claude",
    group: "Claude Code",
    supportsReasoning: true,
    maxContextTokens: 1_000_000,
  },
  {
    id: "claude-opus-5-5",
    name: "Opus 5.5",
    provider: "claude",
    group: "Claude Code",
    supportsReasoning: true,
    maxContextTokens: 1_000_000,
  },
  {
    id: "claude-sonnet-5-5",
    name: "Sonnet 5.5",
    provider: "claude",
    group: "Claude Code",
    supportsReasoning: true,
    maxContextTokens: 1_000_000,
  },
  {
    id: "claude-haiku-5-5",
    name: "Haiku 5.5",
    provider: "claude",
    group: "Claude Code",
    supportsReasoning: true,
    maxContextTokens: 1_000_000,
  },
  // Cursor-exclusive models.
  {
    id: "cursor/gemini-3.8-flash-high",
    name: "Gemini 3.8 Flash",
    provider: "cursor",
    group: "Cursor",
    // `-high` encodes the tier in the token id. Hiding the control entirely
    // was safe but opaque: the designer could not see this always runs high.
    supportsReasoning: true,
    fixedReasoningEffort: "high",
    maxContextTokens: 1_048_576,
  },
  {
    id: "cursor/gemini-3.1-pro",
    name: "Gemini 3.1 Pro",
    provider: "cursor",
    group: "Cursor",
    // Cursor exposes this token with no Studio reasoning tier at all, and the
    // catalog agrees (`efforts: []`, `encodedEffort: null`). The picker offered
    // all four levels here and the backend refused every one of them.
    supportsReasoning: false,
    maxContextTokens: 1_000_000,
  },
  {
    id: "cursor/cursor-grok-4.6-high",
    name: "Grok 4.6",
    provider: "cursor",
    group: "Cursor",
    // The tier is encoded in the token id, so it is the only one that runs.
    // Offering a free choice meant three of the four levels were refused.
    supportsReasoning: true,
    fixedReasoningEffort: "high",
    maxContextTokens: 500_000,
  },
  {
    id: "cursor/grok-4.7-high",
    name: "Grok 4.7",
    provider: "cursor",
    group: "Cursor",
    // `-high` encodes the tier in the token id, like Grok 4.6.
    supportsReasoning: true,
    fixedReasoningEffort: "high",
    maxContextTokens: 256_000,
  },
  {
    id: "cursor/glm-5.2-max",
    name: "GLM 5.2 Max",
    provider: "cursor",
    group: "Cursor",
    // `-max` encodes xhigh in the token id; every other level was refused.
    supportsReasoning: true,
    fixedReasoningEffort: "xhigh",
    maxContextTokens: 1_000_000,
  },
]);

export const REASONING_LEVELS: readonly ReasoningLevelDef[] = [
  {
    id: "low",
    effort: "low",
    name: "Low",
    label: "Low",
    description: "Lighter reasoning for straightforward turns",
    bars: 1,
  },
  {
    id: "medium",
    effort: "medium",
    name: "Medium",
    label: "Medium",
    description: "Balanced reasoning for everyday work",
    bars: 2,
  },
  {
    id: "high",
    effort: "high",
    name: "High",
    label: "High",
    description: "Deeper reasoning for complex edits",
    bars: 3,
  },
  {
    id: "xhigh",
    effort: "xhigh",
    name: "Extra High",
    label: "Extra High",
    description: "Maximum reasoning for hard debugging and architecture",
    bars: 4,
  },
] as const;

export const AGENT_REASONING_LEVELS = REASONING_LEVELS;

export const DEFAULT_AGENT_MODEL_ID: AgentModelId = "gpt-6.1-terra";
export const DEFAULT_AGENT_REASONING_EFFORT: AgentReasoningEffort = "high";
export const DEFAULT_MODEL_ID: ModelId = DEFAULT_AGENT_MODEL_ID;
export const DEFAULT_REASONING: ReasoningLevel = DEFAULT_AGENT_REASONING_EFFORT;
const DEFAULT_AGENT_MODEL_BY_PROVIDER: Record<AgentProvider, AgentModelId> = {
  codex: "gpt-6.1-terra",
  opencode: "z-ai/glm-5.3",
  claude: "claude-sonnet-5-5",
  cursor: "cursor/gemini-3.8-flash-high",
};

function firstModel(): ModelDef {
  const [first] = MODELS;
  if (!first) throw new Error("agent model registry is empty");
  return first;
}

function defaultReasoningLevel(): ReasoningLevelDef {
  const fallback = REASONING_LEVELS.find((level) => level.id === DEFAULT_AGENT_REASONING_EFFORT) ?? REASONING_LEVELS[0];
  if (!fallback) throw new Error("agent reasoning registry is empty");
  return fallback;
}

export function getModel(id: ModelId): ModelDef {
  return MODELS.find((m) => m.id === id) ?? firstModel();
}

/**
 * Which reasoning control, if any, a surface should render for a model — and by
 * the same token whether an effort may travel with its request.
 *
 * Three places used to answer this independently: the desktop selector, the
 * mobile effort drawer, and the send path. Each branched on a different field,
 * so they disagreed. The mobile drawer branched only on `fixedReasoningEffort`
 * and therefore offered every tier for the retired `gpt-5.3-codex` and
 * `cursor/gemini-3.1-pro`, whose capability rows accept none — the worker
 * answers `400 reasoning_effort is not supported for this model` for each one.
 *
 * `model-reasoning-axis.parity.test.ts` holds `supportsReasoning` to the
 * worker's catalog, so this stays the single place the question is decided.
 */
export type ReasoningControlKind = "none" | "fixed" | "selectable";

export function reasoningControlFor(modelId: ModelId): ReasoningControlKind {
  const model = getModel(modelId);
  if (!model.supportsReasoning) return "none";
  return model.fixedReasoningEffort ? "fixed" : "selectable";
}

const CATALOG_EFFORTS_BY_MODEL: ReadonlyMap<string, readonly string[]> = new Map(
  catalog.models.map((model) => [model.id, model.efforts]),
);

/**
 * The tiers a model's reasoning control offers, lowest first: the one tier a
 * fixed policy pins, otherwise the worker catalog's own `efforts` for the row.
 *
 * Drawing all four tiers for every model is how GLM 5.3 offered Extra High and
 * ran it as High (#2988). Reading the generated catalog keeps the desktop bars,
 * the mobile drawer and the send path on the tiers the model actually runs.
 */
export function reasoningLevelsFor(modelId: ModelId): readonly ReasoningLevelDef[] {
  // The same picker model `reasoningControlFor` judges, so the two never disagree.
  const model = getModel(modelId);
  if (reasoningControlFor(model.id) === "none") return [];
  if (model.fixedReasoningEffort) return [getReasoningLevel(model.fixedReasoningEffort)];
  const efforts = CATALOG_EFFORTS_BY_MODEL.get(model.id) ?? [];
  return REASONING_LEVELS.filter((level) => efforts.includes(level.effort));
}

/**
 * Resolve the effort that crosses UI/request boundaries. Persisted effort
 * remains a reusable user preference for models without a fixed policy.
 *
 * A saved tier the model does not run (Medium on GLM 5.3) is NOT moved to one
 * it does: it is shown and sent as saved, the worker refuses it naming the
 * tiers the model runs, and the person picks again (#2988).
 */
export function effectiveAgentReasoningEffort(
  modelId: ModelId,
  preferredEffort: AgentReasoningEffort,
): AgentReasoningEffort {
  return getModel(modelId).fixedReasoningEffort ?? preferredEffort;
}

/**
 * The highest tier at or below `effort` that the model offers to choose, or
 * undefined. Only for lowering — the free trial's ceiling — and the twin of the
 * worker's `offeredEffortAtOrBelow`.
 */
export function offeredReasoningEffortAtOrBelow(
  modelId: ModelId,
  effort: AgentReasoningEffort,
): AgentReasoningEffort | undefined {
  if (getModel(modelId).fixedReasoningEffort) return undefined;
  const bars = getReasoningLevel(effort).bars;
  return reasoningLevelsFor(modelId)
    .filter((level) => level.bars <= bars)
    .at(-1)?.effort;
}

/** The per-MTok price note, or nothing inside the iOS app, which shows no prices (App Review 3.1.1). */
export function visiblePriceNote(option: AgentModelOption): string | undefined {
  return isNativeShell() ? undefined : option.priceNote;
}

export function getAgentModelOption(modelId: string): AgentModelOption {
  const pickerModelId = normalizeAgentModelId(modelId);
  return AGENT_MODEL_OPTIONS.find((model) => model.id === pickerModelId) ?? AGENT_MODEL_OPTIONS[0];
}

/** A stored or linked id this edition does not offer (a Cursor pick on a self-host) restores as the default. */
export function normalizeAgentModelId(modelId: unknown): AgentModelId {
  const normalized = migrateAgentModelId(modelId);
  return AGENT_MODEL_IDS.includes(normalized as AgentModelId) ? (normalized as AgentModelId) : DEFAULT_AGENT_MODEL_ID;
}

function migrateAgentModelId(modelId: unknown): string {
  if (typeof modelId === "string" && CURSOR_RUNTIME_MODEL_ALIASES[modelId]) {
    return CURSOR_RUNTIME_MODEL_ALIASES[modelId];
  }
  // Spark aliases follow `gpt-5.3-codex` to its catalog successor.
  if (modelId === "gpt-5.3-codex-spark" || modelId === "codex-spark") return migrateAgentModelId("gpt-5.3-codex");
  // Retired Cursor-only picks are upgraded in persisted UI/session state so a
  // saved chat continues on the direct successor rather than falling back to
  // the global Codex default. The worker deliberately rejects new 3.6/4.5
  // requests; this mapping only migrates stored selections at the UI boundary.
  // Gemini 3.7 Flash, retired later, reaches 3.8 through the catalog `successor`.
  if (modelId === "cursor/gemini-3.6-flash-high") return "cursor/gemini-3.8-flash-high";
  if (modelId === "cursor/cursor-grok-4.5-high") return "cursor/cursor-grok-4.6-high";
  // Retired models map to the nearest current pick: Opus 4.7/4.8 → Opus 5.5,
  // Sonnet 4.6 → Sonnet 5.5, and every catalog `successor` (Opus 5, Fable 5/5.1,
  // Sonnet 5, Haiku 4.5, GPT-5.6 Terra, Codex Spark 5.3). The worker runs a stored
  // pick of a retired row with a successor on that successor too (`runnableModelId`);
  // rows without one replay on their own model.
  if (
    modelId === "claude-opus-4-7" ||
    modelId === "claude-opus-4-7[1m]" ||
    modelId === "claude-opus-4-7-1m" ||
    modelId === "claude-opus-4-8" ||
    modelId === "claude-opus-4-8[1m]" ||
    modelId === "claude-opus-4-8-1m"
  ) {
    return "claude-opus-5-5";
  }
  if (modelId === "claude-sonnet-4-6") return "claude-sonnet-5-5";
  const successor = typeof modelId === "string" ? RETIRED_MODEL_SUCCESSORS.get(modelId) : undefined;
  if (successor) return successor;
  return typeof modelId === "string" ? modelId : DEFAULT_AGENT_MODEL_ID;
}

export function getDefaultAgentModelForProvider(provider: AgentProvider): AgentModelId {
  return normalizeAgentModelId(DEFAULT_AGENT_MODEL_BY_PROVIDER[provider] ?? DEFAULT_AGENT_MODEL_ID);
}

export function resolveTaskScopedAgentModel(input: {
  taskModel: AgentModelId | undefined;
  sessionModel?: AgentModelId | null | undefined;
  favoriteModel: AgentModelId;
  sessionProvider: AgentProvider | null | undefined;
}): AgentModelId {
  if (input.taskModel) return input.taskModel;
  if (input.sessionModel) return input.sessionModel;
  if (!input.sessionProvider) return input.favoriteModel;
  return getAgentProviderForModel(input.favoriteModel) === input.sessionProvider
    ? input.favoriteModel
    : getDefaultAgentModelForProvider(input.sessionProvider);
}

export function getAgentProviderForModel(modelId: string): AgentProvider {
  return getAgentModelOption(modelId).provider;
}

export function getReasoning(id: ReasoningLevel): ReasoningLevelDef {
  return REASONING_LEVELS.find((l) => l.id === id) ?? defaultReasoningLevel();
}

export function getReasoningLevel(effort: AgentReasoningEffort): ReasoningLevelDef {
  return getReasoning(effort);
}

export function modelToProvider(id: ModelId): AgentProvider {
  return getModel(id).provider;
}

export function isModelId(value: unknown): value is ModelId {
  return typeof value === "string" && MODELS.some((m) => m.id === value);
}

export function isReasoningLevel(value: unknown): value is ReasoningLevel {
  return typeof value === "string" && REASONING_LEVELS.some((l) => l.id === value);
}

export function groupedModels(): Array<{ group: ModelDef["group"]; models: ModelDef[] }> {
  const groups = new Map<ModelDef["group"], ModelDef[]>();
  for (const m of MODELS) {
    const existing = groups.get(m.group);
    if (existing) existing.push(m);
    else groups.set(m.group, [m]);
  }
  return Array.from(groups, ([group, models]) => ({ group, models }));
}
