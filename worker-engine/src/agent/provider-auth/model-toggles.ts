import { isModelSwitchedOff } from "@/agent/model-capabilities/catalog.ts";
import { AGENT_MODELS_BY_PROVIDER } from "@/agent/turn-start.ts";
import { ValidationError } from "@/shared/index.ts";

export const AGENT_MODEL_TOGGLE_PROVIDERS = ["claude", "codex", "opencode", "cursor"] as const;
export type AgentModelToggleProvider = (typeof AGENT_MODEL_TOGGLE_PROVIDERS)[number];

export interface AgentModelToggles {
  providers: Partial<Record<AgentModelToggleProvider, boolean>>;
  models: Record<string, boolean>;
}

export const DEFAULT_AGENT_MODEL_TOGGLES: AgentModelToggles = {
  providers: {},
  models: {},
};

const TOP_LEVEL_KEYS = new Set(["providers", "models"]);
const KNOWN_PROVIDERS = new Set<string>(AGENT_MODEL_TOGGLE_PROVIDERS);
const KNOWN_MODELS = new Set<string>(Object.values(AGENT_MODELS_BY_PROVIDER).flat());

function parseObject(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ValidationError(`${field} must be a JSON object`, { [field]: "must be a JSON object" });
  }
  return value as Record<string, unknown>;
}

function parseJsonb(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new ValidationError("agent_model_toggles must be valid JSON", {
      agent_model_toggles: "must be valid JSON",
    });
  }
}

function parseBooleanMap(
  value: unknown,
  field: "providers" | "models",
  knownKeys: ReadonlySet<string>,
  unknownKeyPolicy: "reject" | "drop" = "reject",
): Record<string, boolean> {
  const object = parseObject(value, `agent_model_toggles.${field}`);
  const parsed: Record<string, boolean> = {};
  for (const [key, enabled] of Object.entries(object)) {
    if (typeof enabled !== "boolean") {
      throw new ValidationError(`agent_model_toggles.${field}.${key} must be a boolean`, {
        [`agent_model_toggles.${field}.${key}`]: "must be a boolean",
      });
    }
    if (!knownKeys.has(key)) {
      if (unknownKeyPolicy === "drop") continue;
      const noun = field === "providers" ? "provider" : "model";
      throw new ValidationError(`agent_model_toggles contains unknown ${noun}: ${key}`, {
        [`agent_model_toggles.${field}.${key}`]: `unknown ${noun}`,
      });
    }
    parsed[key] = enabled;
  }
  return parsed;
}

function parseToggleObject(value: unknown, unknownKeyPolicy: "reject" | "drop"): AgentModelToggles {
  const object = parseObject(value, "agent_model_toggles");
  for (const key of Object.keys(object)) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      throw new ValidationError(`agent_model_toggles contains unknown field: ${key}`, {
        [`agent_model_toggles.${key}`]: "unknown field",
      });
    }
  }
  if (!Object.hasOwn(object, "providers") || !Object.hasOwn(object, "models")) {
    throw new ValidationError("agent_model_toggles requires providers and models", {
      agent_model_toggles: "requires providers and models",
    });
  }
  return {
    providers: parseBooleanMap(object.providers, "providers", KNOWN_PROVIDERS, unknownKeyPolicy),
    models: parseBooleanMap(object.models, "models", KNOWN_MODELS, unknownKeyPolicy),
  };
}

/**
 * Strict boundary parser for the persisted user preference. The shape is
 * sparse by design: missing provider/model entries mean enabled, so catalog
 * additions do not inherit a stale disabled value.
 */
export function parseAgentModelToggles(value: unknown): AgentModelToggles {
  return parseToggleObject(value, "reject");
}

/**
 * PostgreSQL JSONB normally returns an object; tolerate its legacy string
 * form and discard provider/model ids removed from the current catalog.
 * Malformed shapes and non-boolean values still fail closed.
 */
export function parseStoredAgentModelToggles(value: unknown): AgentModelToggles {
  return parseToggleObject(parseJsonb(value), "drop");
}

export function isAgentProviderEnabledForUser(toggles: AgentModelToggles, provider: AgentModelToggleProvider): boolean {
  return toggles.providers[provider] !== false;
}

export function isAgentModelEnabledForUser(
  toggles: AgentModelToggles,
  provider: AgentModelToggleProvider,
  model: string,
): boolean {
  return (
    AGENT_MODELS_BY_PROVIDER[provider].includes(model) &&
    isAgentProviderEnabledForUser(toggles, provider) &&
    !isModelSwitchedOff(toggles.models, model)
  );
}

export function providerForAgentModel(model: string): AgentModelToggleProvider | null {
  return AGENT_MODEL_TOGGLE_PROVIDERS.find((provider) => AGENT_MODELS_BY_PROVIDER[provider].includes(model)) ?? null;
}
