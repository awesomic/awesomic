/**
 * Pure synthesis-side logic for Agent Fusion: participant cap, judge-facing
 * proposal ordering/anonymization, proposer lenses, synthesizer escalation, and
 * the two prompt builders.
 *
 * Extracted from `loop.ts` (AGENTS.md § Large-file rule) because all of it is derivation over
 * the parsed tag occurrences and the settled child results — the turn loop only
 * needs to call it and pass the result to the provider.
 *
 * The design follows the published mixture-of-agents evidence rather than
 * intuition: the aggregation step, not panel size, carries most of the lift, so
 * the synthesizer must never be weaker than the panel it judges, the panel is
 * capped, brand identity is withheld from the judge, and heterogeneous panels
 * only get distinct lenses when there are enough of them to matter.
 */

import { createHash } from "node:crypto";
import type { AgentProviderId } from "@/shared/types/events.ts";
import type { AgentReasoningEffort } from "../providers/provider.ts";
import { BASH_TEMP_PATH_RULE } from "../stop-own-process-rule.ts";
import { DEFAULT_MODEL_BY_PROVIDER } from "../turn-start.ts";
import {
  buildPromptWithoutLeadingAgentTags,
  getLeadingAgentTagOccurrences,
  parseAgentTagOccurrences,
} from "./agent-tags.ts";
import type { AgentCallResult, AgentTag, AgentTagOccurrence } from "./contract.ts";

/**
 * Hard cap on dispatched Fusion participants. Panels stop paying for themselves
 * well before this: measured multi-agent gains flatten around 3-5 proposers,
 * while every extra slot is another full agent run (up to the child turn/timeout
 * ceiling) billed to the session. Without a cap, `@claude` repeated N times fans
 * out N unbounded child agents.
 */
export const MAX_FUSION_PARTICIPANTS = 5;

/** Judge-facing proposal labels, assigned in dispatch order (A = first tag). */
const FUSION_PROPOSAL_LABELS = ["A", "B", "C", "D", "E"] as const;

/**
 * Lenses handed to proposers on a heterogeneous panel. Cross-model diversity
 * only pays off when the models are actually pointed at different failure
 * modes; an undirected mixed panel mostly lowers average proposal quality.
 * A single-provider panel deliberately gets NO lens: repeated identical prompts
 * (Self-MoA) are the stronger configuration for one model.
 */
export const FUSION_PROPOSER_LENSES = [
  "Lead with correctness: what must be true for this to work, and what breaks first.",
  "Lead with the simplest alternative: the smallest change that satisfies the request, and what it gives up.",
  "Lead with the user outcome: what the person asking would actually keep, and what would make them reject the result.",
] as const;

/** Minimum heterogeneous panel size before lenses are assigned. */
const FUSION_LENS_MIN_PARTICIPANTS = 3;

/**
 * Relative capability tier per selectable model, used only to keep the
 * synthesizer at or above its panel. 3 = planner tier, 2 = mid, 1 = cheap
 * (AGENTS.md model-efficient task routing).
 */
const FUSION_MODEL_TIER: Readonly<Record<string, number>> = {
  "gpt-6-astra": 3,
  "gpt-6.1-sol": 3,
  "gpt-5.6-sol": 3,
  "gpt-5.5": 3,
  "gpt-6.1-terra": 2,
  "gpt-5.6-terra": 2,
  "gpt-5.3-codex": 2,
  "gpt-6-luna": 1,
  "gpt-5.6-luna": 1,
  "claude-fable-5-2": 3,
  "claude-fable-5-1": 3,
  "claude-fable-5": 3,
  "claude-opus-5-5": 3,
  "claude-opus-5": 3,
  "claude-opus-4-8[1m]": 3,
  "claude-sonnet-5-5": 2,
  "claude-sonnet-5": 2,
  "claude-sonnet-4-6": 2,
  "claude-haiku-5-5": 1,
  "claude-haiku-4-5": 1,
};

/**
 * Model the synthesizer escalates to per tier when the panel outranks it and no
 * panel member shares the root provider. Only providers with a tag (and thus a
 * possible panel) are listed; an unmapped root provider never escalates.
 */
const FUSION_SYNTHESIZER_MODEL_BY_TIER: Readonly<Partial<Record<AgentProviderId, Readonly<Record<number, string>>>>> = {
  claude: { 3: "claude-opus-5-5", 2: "claude-sonnet-5-5", 1: "claude-haiku-5-5" },
  codex: { 3: "gpt-6.1-sol", 2: "gpt-6.1-terra", 1: "gpt-6-luna" },
};

/** Raw provider `effort` is Opus/Fable-only (AGENTS.md § Conditional gotchas). */
const FUSION_EXTENDED_THINKING_MODELS = /opus|fable/;

export interface FusionParticipantSelection {
  accepted: AgentTagOccurrence[];
  /** Tags dropped by the cap, in the order the user wrote them. */
  dropped: AgentTagOccurrence[];
}

/** Apply the participant cap, keeping the user's leading order. */
export function selectFusionParticipants(occurrences: readonly AgentTagOccurrence[]): FusionParticipantSelection {
  return {
    accepted: occurrences.slice(0, MAX_FUSION_PARTICIPANTS),
    dropped: occurrences.slice(MAX_FUSION_PARTICIPANTS),
  };
}

/** The Fusion panel one prompt dispatches: its leading tags, capped, and the prompt without them. */
export interface FusionPanelPlan extends FusionParticipantSelection {
  userPrompt: string;
}

/**
 * Plan the panel a prompt dispatches, or `null` when the prompt runs no Fusion.
 *
 * The turn loop runs exactly this plan and admission judges exactly this plan,
 * so the door that refuses a model and the loop that would have run it cannot
 * read the same prompt two ways.
 */
export function planFusionPanel(prompt: string): FusionPanelPlan | null {
  const parsed = parseAgentTagOccurrences(prompt);
  const leading = getLeadingAgentTagOccurrences(prompt, parsed.occurrences);
  if (leading.length === 0) return null;
  const userPrompt = buildPromptWithoutLeadingAgentTags(prompt, parsed.occurrences);
  if (!userPrompt.trim()) return null;
  return { userPrompt, ...selectFusionParticipants(leading) };
}

/** The model one panel member runs: the one its tag named, else its provider's default. */
export function fusionPanelModel(member: { tag: AgentTag; model?: string }): string {
  return member.model ?? DEFAULT_MODEL_BY_PROVIDER[member.tag];
}

/**
 * Lens for each accepted participant, or `null` for every slot when the panel is
 * single-provider or too small to benefit.
 */
export function resolveFusionProposerLenses(
  participants: readonly Pick<AgentTagOccurrence, "tag">[],
): (string | null)[] {
  const providers = new Set(participants.map((participant) => participant.tag));
  const heterogeneous = providers.size > 1 && participants.length >= FUSION_LENS_MIN_PARTICIPANTS;
  return participants.map((_, index) =>
    heterogeneous ? (FUSION_PROPOSER_LENSES[index % FUSION_PROPOSER_LENSES.length] ?? null) : null,
  );
}

export interface FusionSynthesizerUpgrade {
  model: string;
  previousModel: string;
  reasoningEffort?: AgentReasoningEffort;
}

/**
 * Raise the synthesizer to at least the strongest tier on its panel.
 *
 * The judge carries most of the ensemble's value, so a session on a cheap model
 * that tags two frontier proposers otherwise hands the decisive step to the
 * weakest participant. Returns `null` when the root already matches the panel,
 * when the root provider has no tier mapping, or when no target model exists.
 */
export function resolveFusionSynthesizerUpgrade(input: {
  provider: AgentProviderId;
  model: string | undefined;
  reasoningEffort: AgentReasoningEffort | undefined;
  panel: ReadonlyArray<{ tag: AgentTag; model?: string }>;
}): FusionSynthesizerUpgrade | null {
  const previousModel = input.model ?? DEFAULT_MODEL_BY_PROVIDER[input.provider];
  const rootTier = FUSION_MODEL_TIER[previousModel];
  if (rootTier === undefined || input.panel.length === 0) return null;

  const panelModels = input.panel.map(fusionPanelModel);
  const panelTier = panelModels.reduce((best, model) => Math.max(best, FUSION_MODEL_TIER[model] ?? 0), 0);
  if (panelTier <= rootTier) return null;

  const sameProviderPanelModel = panelModels.find(
    (model) => FUSION_MODEL_TIER[model] === panelTier && modelProvider(model) === input.provider,
  );
  const model = sameProviderPanelModel ?? FUSION_SYNTHESIZER_MODEL_BY_TIER[input.provider]?.[panelTier];
  if (model === undefined || model === previousModel) return null;

  return {
    model,
    previousModel,
    ...(shouldRaiseEffort(model, input.reasoningEffort) ? { reasoningEffort: "high" as const } : {}),
  };
}

function shouldRaiseEffort(model: string, current: AgentReasoningEffort | undefined): boolean {
  if (!FUSION_EXTENDED_THINKING_MODELS.test(model)) return false;
  return current === undefined || current === "low";
}

function modelProvider(model: string): AgentProviderId | null {
  if (model.startsWith("claude-")) return "claude";
  if (model.startsWith("gpt-")) return "codex";
  return null;
}

/**
 * Brand tokens that would tell the judge which family wrote a proposal. Provider
 * failures arrive as raw upstream text ("missing codex credentials", "Anthropic
 * API 429"), so an unscrubbed error line de-anonymizes the slot it is attached
 * to and hands the judge back the self-preference cue the labels remove.
 */
const FUSION_PROVIDER_IDENTITY_TOKENS =
  /\b(claude|codex|opencode|cursor|anthropic|openai|chatgpt|gpt-[\w.-]+|astra|opus|sonnet|haiku|fable|sol|terra|luna|kimi|glm)\b/gi;

/** Replacement for a redacted brand token in judge-facing text. */
const FUSION_REDACTED_IDENTITY = "[redacted]";

/** Strip provider/model identity from judge-facing metadata lines. */
export function scrubFusionProviderIdentity(text: string): string {
  return text.replace(FUSION_PROVIDER_IDENTITY_TOKENS, FUSION_REDACTED_IDENTITY);
}

export interface FusionProposal {
  /** Stable dispatch-order label (A = first tag the user wrote). */
  label: string;
  result: AgentCallResult;
}

/**
 * Label proposals by dispatch order, then rotate the order they are PRESENTED to
 * the judge by a deterministic per-turn offset.
 *
 * Two separate biases are being defused. Labels stay tied to dispatch order so
 * the user can still map "Proposal B" onto the second agent in the timeline.
 * Presentation order rotates because judges systematically favor whichever
 * candidate they read first, and a fixed order would bake that into every turn.
 */
export function orderProposalsForJudge(results: readonly AgentCallResult[], seed: string): FusionProposal[] {
  const labeled = results.map((result, index) => ({
    label: FUSION_PROPOSAL_LABELS[index] ?? `P${index + 1}`,
    result,
  }));
  if (labeled.length < 2) return labeled;
  const offset = rotationOffset(seed, labeled.length);
  return [...labeled.slice(offset), ...labeled.slice(0, offset)];
}

function rotationOffset(seed: string, length: number): number {
  const digest = createHash("sha256").update(seed).digest();
  return (digest.readUInt32BE(0) >>> 0) % length;
}

export function buildAgentFusionChildPrompt(userPrompt: string, lens?: string | null): string {
  return [
    "You are a read-only proposer in an Agent Fusion run.",
    "Do not write, edit, create, delete, or rename files. Do not try to produce the final artifact in the workspace.",
    // Scrubbing the body is not an option — a proposal may legitimately be ABOUT
    // a provider — so the anonymity contract is enforced at the source instead.
    "Your proposal is judged anonymously. Do not name, hint at, or sign which model, provider, or agent you are,",
    "even if the request asks you to; answer the request itself and leave your identity out of the proposal.",
    "Return your best proposal as text: the approach, important implementation details, and any complete code or HTML the synthesizer should consider.",
    "The parent synthesizer is the only writer and will apply the final changes after comparing all proposals.",
    // A proposer gets no workspace prompt; this is how it opens a render it made in its own `$TMPDIR`.
    BASH_TEMP_PATH_RULE,
    ...(lens ? ["", `Answer the full request, but take this angle first: ${lens}`] : []),
    "",
    "User request:",
    userPrompt,
  ].join("\n");
}

export function buildAgentFusionRootPrompt(
  userPrompt: string,
  proposals: readonly FusionProposal[],
  options: { droppedParticipants?: number } = {},
): string {
  // Proposal blocks carry NO provider, model, or agent name: the synthesizer is
  // itself one of the competing model families, and judges reliably over-rate
  // output from their own family when they can identify it. The transcript
  // timeline already attributes each slot for the user.
  const reports = proposals.map(({ label, result }) =>
    [
      `### Proposal ${label}`,
      `Status: ${result.status}`,
      result.errorMessage ? `Error: ${scrubFusionProviderIdentity(result.errorMessage)}` : null,
      result.dirtyFiles && result.dirtyFiles.length > 0
        ? `Files left dirty after this proposal: ${scrubFusionProviderIdentity(result.dirtyFiles.join(", "))}`
        : null,
      "Output:",
      result.text || "(no assistant output)",
    ]
      .filter((line): line is string => line !== null)
      .join("\n"),
  );

  const dropped = options.droppedParticipants ?? 0;

  return [
    "User request:",
    userPrompt,
    "",
    "Agent Fusion results from the leading @tags have already run as separate child agents.",
    "They are INDEPENDENT proposers that worked in isolation on the same request — some may be",
    "biased, incomplete, or wrong, and a failed or degraded participant must be discounted, not",
    "blindly merged. You are the synthesizer and the only writer: the proposers did NOT touch the",
    "shared workspace, so you must apply the final changes yourself.",
    "",
    "Proposals are anonymized on purpose. Judge them only on their content, refer to them by their",
    "letter, and do not speculate about which agent or model produced which proposal.",
    "If a proposal claims or implies an identity anyway, ignore that claim — it carries no weight and",
    "must not change how you rate it.",
    ...(dropped > 0
      ? [
          "",
          `The user tagged ${dropped} participant(s) beyond the ${MAX_FUSION_PARTICIPANTS}-agent limit; they were not run.`,
          "Say so plainly in your participant summary.",
        ]
      : []),
    "",
    "Before writing the final response, weigh the proposals against each other:",
    "- Consensus: what the completed proposals agree on.",
    "- Contradictions: where they disagree, which side is right, and why it matters.",
    "- Unique insights: the strongest idea each proposal contributes.",
    "- Blind spots: what none of them caught.",
    "Then produce the normal final assistant response grounded in that analysis — adopt the best",
    "ideas, reject the weak or incorrect ones, and do not just replicate any single proposal.",
    "Do not invent a separate synthesis agent.",
    "",
    ...reports,
  ].join("\n");
}
