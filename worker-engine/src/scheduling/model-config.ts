import { assertRequestedEffortSupported } from "@/agent/model-capabilities/admission.ts";
import { capabilityRow, modelOwnEffort, runnableModelId } from "@/agent/model-capabilities/catalog.ts";
import { admitTrialEffort, type TrialModelPolicy } from "@/agent/model-capabilities/trial-model-policy.ts";
import type { AgentReasoningEffort } from "@/agent/providers/provider.ts";
import {
  AGENT_MODELS_BY_PROVIDER,
  assertSelectableModel,
  assertSupportedModel,
  DEFAULT_MODEL_BY_PROVIDER,
} from "@/agent/turn-start.ts";
import { ValidationError } from "@/shared/index.ts";
import type { AgentProviderId } from "@/shared/types/events.ts";

export type ScheduleProvider = AgentProviderId;

export const DEFAULT_SCHEDULE_PROVIDER: ScheduleProvider = "claude";
/** Reuses the canonical per-provider defaults (turn-start) — one source of truth. */
export const DEFAULT_SCHEDULE_MODEL_BY_PROVIDER: Record<ScheduleProvider, string> = DEFAULT_MODEL_BY_PROVIDER;
export const DEFAULT_SCHEDULE_MODEL = DEFAULT_SCHEDULE_MODEL_BY_PROVIDER[DEFAULT_SCHEDULE_PROVIDER];
export const DEFAULT_SCHEDULE_REASONING_EFFORT: AgentReasoningEffort = "high";

const SCHEDULE_REASONING_EFFORTS: readonly AgentReasoningEffort[] = ["low", "medium", "high", "xhigh"];

/**
 * The providers a schedule may name, projected from the capability catalog via
 * `AGENT_MODELS_BY_PROVIDER` rather than written out again. Two hand-kept
 * copies of this list already disagreed: the API route's copy was authored when
 * OpenCode was added and never learned about Cursor, so `provider: "cursor"`
 * was refused at the door while `model: "cursor/…"` — which infers the very
 * same provider — was accepted. Projecting it means a provider is schedulable
 * exactly when the catalog declares rows for it, with no second edit to forget.
 */
export const SCHEDULE_PROVIDERS: readonly ScheduleProvider[] = Object.freeze(
  Object.keys(AGENT_MODELS_BY_PROVIDER) as ScheduleProvider[],
);

/**
 * The same vocabulary shaped for `z.enum`, which needs a non-empty tuple.
 *
 * The agent-facing schedule tools (`agent/capabilities/schedule-tool.ts`,
 * `tools/mcp-schedule.ts`) each carried their own `["claude","codex","opencode"]`
 * literal. They were authored before Cursor and never learned about it, so
 * `POST /scheduled-runs` accepted `provider: "cursor"` while asking the in-chat
 * agent to schedule the same thing failed schema validation — and worse, the
 * sibling `model` field is free-form and `normalizeScheduleModelConfig` infers
 * the provider from the model id, so omitting the blocked field got you the
 * exact route the enum "forbade". Deriving it here is the same fix the HTTP
 * route already got.
 */
export const SCHEDULE_PROVIDERS_ENUM = SCHEDULE_PROVIDERS as unknown as [ScheduleProvider, ...ScheduleProvider[]];

const SCHEDULE_PROVIDER_MESSAGE = `must be one of: ${SCHEDULE_PROVIDERS.join(", ")}`;

function isScheduleProvider(value: unknown): value is ScheduleProvider {
  return typeof value === "string" && SCHEDULE_PROVIDERS.includes(value as ScheduleProvider);
}

/**
 * Parse a caller-supplied provider at an API boundary. Absent stays absent —
 * the normalizer infers it from the model — and anything else is refused here
 * with the same vocabulary `normalizeScheduleModelConfig` enforces, so the two
 * doors into a schedule cannot answer differently.
 */
export function parseScheduleProvider(value: unknown): ScheduleProvider | undefined {
  if (value === undefined || value === null) return undefined;
  if (isScheduleProvider(value)) return value;
  throw new ValidationError(`provider ${SCHEDULE_PROVIDER_MESSAGE}`, { provider: SCHEDULE_PROVIDER_MESSAGE });
}

export function providerForScheduleModel(model: string): ScheduleProvider | null {
  for (const [provider, models] of Object.entries(AGENT_MODELS_BY_PROVIDER) as Array<
    [ScheduleProvider, readonly string[]]
  >) {
    if (models.includes(model)) return provider;
  }
  return null;
}

/** The caller supplied no tier at all, so there is no request to preserve. */
function reasoningEffortOmitted(value: unknown): boolean {
  return value === undefined || value === null || value === "";
}

export function normalizeScheduleReasoningEffort(value: unknown): AgentReasoningEffort {
  if (reasoningEffortOmitted(value)) return DEFAULT_SCHEDULE_REASONING_EFFORT;
  if (typeof value === "string" && SCHEDULE_REASONING_EFFORTS.includes(value as AgentReasoningEffort)) {
    return value as AgentReasoningEffort;
  }
  throw new ValidationError("reasoning_effort must be low, medium, high, or xhigh", {
    reasoning_effort: "must be low, medium, high, or xhigh",
  });
}

/**
 * The tier the catalog itself declares for a model whose schedule names none.
 *
 * Two declarations answer this, and both are facts about the MODEL rather than
 * a rewrite of anybody's request:
 *
 * - `effort.fixed` — Studio pins the model to one tier (`providers/opencode`
 *   forces Kimi K3 to `max` whatever it is handed), so that IS its tier.
 * - a `token_encoded` id's `whenOmitted` — the tier lives in the model token
 *   itself and there is no separate effort argument to carry another one.
 *
 * `DEFAULT_SCHEDULE_REASONING_EFFORT` is a blanket "high": a request
 * construction default, not a fact about any model (see
 * model-capabilities/catalog.ts). Storing it against `cursor/glm-5.2-max`,
 * which runs Cursor's top tier, recorded a tier the token provably never runs.
 *
 * Consulted ONLY for an omitted tier. Letting either declaration win over a
 * tier the caller actually asked for is what silently rewrote the user's
 * choice — see `normalizeScheduleModelConfig`.
 */
function catalogEffortFor(model: string): AgentReasoningEffort | null {
  return modelOwnEffort(model);
}

function assertSchedulableEffortState(model: string): void {
  if (capabilityRow(model)?.effort.whenOmitted !== "provider_managed") return;
  throw new ValidationError("model reasoning is provider-managed and cannot be scheduled yet", {
    reasoning_effort:
      "scheduled runs can only store low, medium, high, or xhigh; choose a model with a Studio-comparable tier",
  });
}

export function normalizeScheduleModelConfig(input: {
  provider?: unknown;
  model?: unknown;
  reasoningEffort?: unknown;
  /** Existing schedules may replay retired models unless the runtime itself cannot execute them. */
  allowReplayOnlyModel?: boolean;
  /**
   * The creator's free-trial policy (`trial-model-policy.ts`), when saving a
   * schedule: an omitted tier is stored as its default, and a tier above its
   * ceiling — asked for or defaulted — is refused. The fire re-checks the
   * stored tier itself (`start-scheduled-turn.ts`).
   */
  trial?: TrialModelPolicy | null;
}): { provider: ScheduleProvider; model: string; reasoningEffort: AgentReasoningEffort } {
  parseScheduleProvider(input.provider);

  const rawModel = typeof input.model === "string" ? input.model.trim() : input.model;
  if (rawModel !== undefined && rawModel !== null && rawModel !== "" && typeof rawModel !== "string") {
    throw new ValidationError("model must be a valid model id", { model: "must be a valid model id" });
  }

  const inferredProvider = typeof rawModel === "string" && rawModel ? providerForScheduleModel(rawModel) : null;
  const provider =
    (input.provider as ScheduleProvider | null | undefined) ?? inferredProvider ?? DEFAULT_SCHEDULE_PROVIDER;
  // A schedule saved on a model that has since retired runs, and is re-saved, as its successor.
  const model =
    typeof rawModel === "string" && rawModel
      ? runnableModelId(rawModel)
      : (DEFAULT_SCHEDULE_MODEL_BY_PROVIDER[provider] ?? DEFAULT_SCHEDULE_MODEL);

  const modelProvider = providerForScheduleModel(model);
  if (!modelProvider) {
    throw new ValidationError("model is not supported for scheduled runs", { model: "unsupported model" });
  }
  if (modelProvider !== provider) {
    throw new ValidationError("model is not supported for provider", {
      model: `model belongs to ${modelProvider}, not ${provider}`,
    });
  }
  if (input.allowReplayOnlyModel) {
    assertSupportedModel(model, provider);
  } else {
    assertSelectableModel(model, provider);
  }
  assertSchedulableEffortState(model);

  // The tier the CALLER asked for, or `undefined` when they asked for nothing.
  // Held apart from the resolved tier on purpose: only an explicit request can
  // conflict with the model, and only an omitted one may take the catalog's
  // answer.
  const requestedEffort = reasoningEffortOmitted(input.reasoningEffort)
    ? undefined
    : normalizeScheduleReasoningEffort(input.reasoningEffort);

  // The one admission boundary sees the caller's OWN tier, before anything
  // here resolves a default.
  //
  // It used to be handed the RESOLVED tier, and resolution applied
  // `effort.fixed` first — so for a model Studio pins to one tier the caller's
  // value had already been replaced by the time the boundary looked at it, and
  // the check passed on a value the caller never sent. The chat route refuses
  // that same pair (agent-message-route-admission.ts), so asking for Kimi K3
  // at Low was a 400 in chat and a silent upgrade to Max here: the schedule
  // was created, ran and displayed Max forever with nothing saying the tier had
  // changed, and `RouteDecisionV1.requested.effort` — the durable record of
  // what the user ASKED for — recorded Max too. Admitting the request BEFORE
  // resolving it is what makes the two doors agree; asserting afterwards never
  // could, whatever the comment here used to claim.
  assertRequestedEffortSupported(model, provider, requestedEffort);

  // Only an omitted tier takes the catalog's own answer, and only when the
  // catalog declares one; otherwise the blanket construction default applies.
  // A trial's default is the trial's tier as this model runs it (Low on GLM
  // 5.3, which has no Medium), the same fill the chat door uses.
  const reasoningEffort =
    requestedEffort ??
    catalogEffortFor(model) ??
    admitTrialEffort(input.trial ?? null, model, undefined) ??
    DEFAULT_SCHEDULE_REASONING_EFFORT;
  admitTrialEffort(input.trial ?? null, model, reasoningEffort);

  // A schedule persists exactly ONE tier and fires at it, so the resolved tier
  // must be one the model actually runs even when nobody named it. This is the
  // no-request case the assertion above deliberately lets through:
  // `cursor/gemini-3.1-pro` exposes no Studio tier at all, and without this the blanket
  // default would be stored against it and run as a tier it cannot express.
  assertRequestedEffortSupported(model, provider, reasoningEffort);

  return { provider, model, reasoningEffort };
}
