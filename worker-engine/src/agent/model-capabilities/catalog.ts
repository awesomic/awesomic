/**
 * The canonical catalog: one row per selectable execution token, plus explicit
 * legacy replay rows for tokens that are no longer offered but still appear in
 * persisted turns.
 *
 * A row describes what a token ACTUALLY does, not what a picker advertises.
 * The two are not the same thing, and conflating them is how Studio ended up
 * changing reasoning tiers without telling anyone:
 *
 * - `effort.selectable` is the picker surface (which tiers a user may choose).
 * - `effort.whenOmitted` is the physical truth (which tier actually runs when
 *   the request carries no effort).
 *
 * `whenOmitted` is `null` for most rows because omitting a Studio effort does
 * NOT produce "high" anywhere. Verified against the adapters:
 *
 * - claude Opus/Fable — `effort` is forwarded raw and `thinking` is adaptive;
 *   omitting it leaves the tier to the SDK (providers/claude/adapter.ts:110).
 * - claude Sonnet/Haiku — an effort becomes a thinking budget; omitting it
 *   disables extended thinking entirely (providers/claude/adapter.ts:78-80).
 * - codex — `-c model_reasoning_effort=` is only emitted when an effort is
 *   present (providers/codex/tool-config.ts:59).
 * - opencode — no `--variant` is passed when no effort is supplied, and the
 *   inline OpenRouter declaration falls back to the adapter's own `medium`
 *   default (providers/opencode/sandbox-env.ts), which OpenRouter maps to the
 *   model's nearest tier on a model without Medium, EXCEPT Kimi K3, which is
 *   hard-pinned to `max`.
 *
 * "high" is a REQUEST-CONSTRUCTION default in the UI picker and the scheduler.
 * It was never a provider default, and treating it as one is what let an
 * effort-less Kimi K3 request reach a Cursor `-high` token.
 */

import { createHash } from "node:crypto";
import {
  OPENCODE_GLM_5_3_CONTEXT_WINDOW_TOKENS,
  OPENCODE_GLM_5_3_MODEL_ID,
  OPENCODE_KIMI_K3_CONTEXT_WINDOW_TOKENS,
} from "@/agent/model-ids.ts";
import type {
  AgentProviderId,
  BillingIdentity,
  EffectiveEffort,
  EffortExpression,
  HarnessKind,
  ResumeBehaviour,
  SelectionKind,
  StudioEffort,
  ToolCapability,
} from "./types.ts";

/**
 * The date half of the revision. Move it when the rows change for a reason a
 * human should see; the digest half moves on its own.
 */
const CATALOG_REVISION_DATE = "2026-11-25";

export interface EffortPolicy {
  /** How a tier physically reaches the provider for this row. */
  expression: EffortExpression;
  /** Studio efforts a caller may select. Empty = the picker must not offer an effort control. */
  selectable: readonly StudioEffort[];
  /** The tier that actually runs when the request omits an effort. `null` = no explicit tier is set. */
  whenOmitted: EffectiveEffort;
  /** Studio pins this tier regardless of the request (Kimi K3). Overrides both fields above. */
  fixed: StudioEffort | null;
}

export interface CapabilityRow {
  /** The Studio-visible id: what appears in API payloads and persisted execution context. */
  id: string;
  provider: AgentProviderId;
  /** The token the adapter actually sends. Differs from `id` only where Studio namespaces it. */
  token: string;
  displayName: string;
  /**
   * Rows sharing an underlying vendor model AND revision. An equivalence claim
   * is only ever admissible WITHIN a class — and even then only with evidence.
   */
  equivalenceClass: string;
  /** false = legacy replay only: valid for stored turns, never offered as a new selection. */
  selectable: boolean;
  /**
   * The selectable row that replaced this retired one, or null. A saved team
   * allowlist entry or an explicit `@claude/<id>` tag naming the retired id
   * means the successor now: the owner allowed "Opus", not a frozen token.
   */
  successor: string | null;
  selectionKind: SelectionKind;
  effort: EffortPolicy;
  /** null = Studio has no authoritative context window for this row. */
  contextTokens: number | null;
  harness: HarnessKind;
  billingIdentity: BillingIdentity;
  tools: readonly ToolCapability[];
  resume: ResumeBehaviour;
  /** Cursor routes cannot carry Studio filesystem authority on an unconfined host runtime. */
  requiresIsolatedRuntime: boolean;
}

const ALL_EFFORTS: readonly StudioEffort[] = ["low", "medium", "high", "xhigh"];

/**
 * Studio's own MCP surface. Transparent Cursor routing exposes Browser and
 * Studio Docs only (see providers/cursor/routing.ts) — media and quality work
 * therefore has no admissible Cursor row at all.
 */
const NATIVE_TOOLS: readonly ToolCapability[] = [
  "workspace_files",
  "browser_mcp",
  "studio_docs_mcp",
  "media_mcp",
  "quality_mcp",
  "schedule_mcp",
];
const CURSOR_TOOLS: readonly ToolCapability[] = ["workspace_files", "browser_mcp", "studio_docs_mcp"];

/**
 * Opus/Fable and Sonnet/Haiku 5.5 forward a raw `effort` to the SDK; every other Claude id converts
 * the effort into a thinking budget instead (providers/claude/model-policy.ts).
 * Either way an omitted effort produces no Studio tier: raw-effort models leave
 * it to the SDK, budget models get no extended thinking at all.
 */
function claudeEffort(rawEffort: boolean): EffortPolicy {
  return {
    expression: rawEffort ? "sdk_field" : "sdk_thinking_budget",
    selectable: ALL_EFFORTS,
    whenOmitted: null,
    fixed: null,
  };
}

function codexEffort(selectable: readonly StudioEffort[]): EffortPolicy {
  return { expression: "cli_flag", selectable, whenOmitted: null, fixed: null };
}

/** A Cursor token that encodes its tier in the token itself. There is no separate CLI flag. */
function cursorTokenEffort(encoded: EffectiveEffort): EffortPolicy {
  // Only a real Studio tier is "encoded in the token". A bare token encodes
  // nothing, and `provider_managed` means Cursor picks the reasoning itself —
  // neither is a tier this row can be compared against.
  const expression: EffortExpression = encoded === null || encoded === "provider_managed" ? "none" : "token_encoded";
  return { expression, selectable: [], whenOmitted: encoded, fixed: null };
}

function nativeRow(
  row: Pick<CapabilityRow, "id" | "provider" | "displayName" | "equivalenceClass" | "effort" | "contextTokens"> &
    Partial<Pick<CapabilityRow, "selectable" | "successor" | "harness" | "resume">>,
): CapabilityRow {
  const harness: HarnessKind =
    row.harness ??
    (row.provider === "claude" ? "claude_code" : row.provider === "codex" ? "codex_cli" : "opencode_cli");
  return {
    token: row.id,
    selectable: row.selectable ?? true,
    successor: row.successor ?? null,
    selectionKind: "pinned",
    harness,
    billingIdentity: "studio_native_key",
    tools: NATIVE_TOOLS,
    resume: row.resume ?? "same_thread",
    requiresIsolatedRuntime: false,
    ...row,
  };
}

function cursorRow(
  row: Pick<CapabilityRow, "id" | "displayName" | "equivalenceClass" | "effort" | "contextTokens"> &
    Partial<Pick<CapabilityRow, "selectable" | "successor" | "selectionKind">>,
): CapabilityRow {
  return {
    provider: "cursor",
    // The `cursor/` namespace exists only so model→provider stays unambiguous.
    // The CLI receives the bare token (providers/cursor/cli-args.ts).
    token: row.id.startsWith("cursor/") ? row.id.slice("cursor/".length) : row.id,
    selectable: row.selectable ?? true,
    successor: null,
    selectionKind: row.selectionKind ?? "pinned",
    harness: "cursor_agent",
    billingIdentity: "cursor_team",
    tools: CURSOR_TOOLS,
    resume: "same_thread",
    requiresIsolatedRuntime: true,
    ...row,
  };
}

export const CAPABILITY_ROWS: readonly CapabilityRow[] = [
  // ---- Claude (native) ----
  // Needs Claude Code >= 2.1.321 in every Claude runtime (SDK pin, sandbox
  // snapshot, DO runner) — see sandbox/image/manifest.ts SANDBOX_CLAUDE_VERSION.
  nativeRow({
    id: "claude-fable-5-2",
    provider: "claude",
    displayName: "Fable 5.2",
    equivalenceClass: "anthropic:fable-5-2",
    effort: claudeEffort(true),
    contextTokens: 1_000_000,
  }),
  // Retired from the picker; still accepted so persisted Fable 5.1 turns replay.
  nativeRow({
    id: "claude-fable-5-1",
    provider: "claude",
    displayName: "Fable 5.1",
    equivalenceClass: "anthropic:fable-5-1",
    effort: claudeEffort(true),
    contextTokens: 1_000_000,
    selectable: false,
    successor: "claude-fable-5-2",
  }),
  // Retired from the picker; still accepted so persisted Fable 5 turns replay.
  nativeRow({
    id: "claude-fable-5",
    provider: "claude",
    displayName: "Fable 5",
    equivalenceClass: "anthropic:fable-5",
    effort: claudeEffort(true),
    contextTokens: 1_000_000,
    selectable: false,
    successor: "claude-fable-5-2",
  }),
  // Needs Claude Code >= 2.1.280 in every Claude runtime — see
  // sandbox/image/manifest.ts SANDBOX_CLAUDE_VERSION.
  nativeRow({
    id: "claude-opus-5-5",
    provider: "claude",
    displayName: "Opus 5.5",
    equivalenceClass: "anthropic:opus-5-5",
    effort: claudeEffort(true),
    contextTokens: 1_000_000,
  }),
  // Retired from the picker; still accepted so persisted Opus 5 turns replay.
  nativeRow({
    id: "claude-opus-5",
    provider: "claude",
    displayName: "Opus 5",
    equivalenceClass: "anthropic:opus-5",
    effort: claudeEffort(true),
    contextTokens: 1_000_000,
    selectable: false,
    successor: "claude-opus-5-5",
  }),
  // Sonnet 5.5 and Haiku 5.5 need Claude Code >= 2.1.293 in every Claude
  // runtime — see sandbox/image/manifest.ts SANDBOX_CLAUDE_VERSION. Unlike
  // Sonnet 5 and Haiku 4.5 they reject a manual thinking budget (400) and take
  // adaptive thinking with the raw `effort` field, like Opus and Fable.
  nativeRow({
    id: "claude-sonnet-5-5",
    provider: "claude",
    displayName: "Sonnet 5.5",
    equivalenceClass: "anthropic:sonnet-5-5",
    effort: claudeEffort(true),
    contextTokens: 1_000_000,
  }),
  // Retired from the picker; still accepted so persisted Sonnet 5 turns replay.
  nativeRow({
    id: "claude-sonnet-5",
    provider: "claude",
    displayName: "Sonnet 5",
    equivalenceClass: "anthropic:sonnet-5",
    effort: claudeEffort(false),
    contextTokens: 1_000_000,
    selectable: false,
    successor: "claude-sonnet-5-5",
  }),
  nativeRow({
    id: "claude-haiku-5-5",
    provider: "claude",
    displayName: "Haiku 5.5",
    equivalenceClass: "anthropic:haiku-5-5",
    effort: claudeEffort(true),
    contextTokens: 1_000_000,
  }),
  // Retired from the picker; still accepted so persisted Haiku 4.5 turns replay.
  nativeRow({
    id: "claude-haiku-4-5",
    provider: "claude",
    displayName: "Haiku 4.5",
    equivalenceClass: "anthropic:haiku-4-5",
    effort: claudeEffort(false),
    contextTokens: 200_000,
    selectable: false,
    successor: "claude-haiku-5-5",
  }),
  // Retired from the picker; still accepted so in-flight persisted turns replay.
  nativeRow({
    id: "claude-opus-4-8[1m]",
    provider: "claude",
    displayName: "Opus 4.8 1M",
    equivalenceClass: "anthropic:opus-4-8",
    effort: claudeEffort(true),
    contextTokens: 1_000_000,
    selectable: false,
  }),
  nativeRow({
    id: "claude-sonnet-4-6",
    provider: "claude",
    displayName: "Sonnet 4.6",
    equivalenceClass: "anthropic:sonnet-4-6",
    effort: claudeEffort(false),
    contextTokens: 1_000_000,
    selectable: false,
  }),

  // ---- Codex (native) ----
  // No Cursor row: the pinned authenticated inventory (evidence.ts) does not
  // advertise a GPT-6 token, so Astra, GPT-6.1 Sol and GPT-6 Luna run on the
  // native Codex key only.
  nativeRow({
    id: "gpt-6-astra",
    provider: "codex",
    displayName: "GPT-6 Astra",
    equivalenceClass: "openai:gpt-6-astra",
    effort: codexEffort(ALL_EFFORTS),
    contextTokens: 1_050_000,
  }),
  // GPT-6.1 Sol and GPT-6 Luna need Codex CLI >= 0.156.1 in every Codex
  // runtime — see sandbox/image/manifest.ts SANDBOX_CODEX_VERSION.
  nativeRow({
    id: "gpt-6.1-sol",
    provider: "codex",
    displayName: "GPT-6.1 Sol",
    equivalenceClass: "openai:gpt-6.1-sol",
    effort: codexEffort(ALL_EFFORTS),
    contextTokens: 1_050_000,
  }),
  // Retired from the picker (OpenAI shuts GPT-5.5 down on 2026-10-14); still
  // accepted so persisted turns replay.
  nativeRow({
    id: "gpt-5.5",
    provider: "codex",
    displayName: "GPT-5.5",
    equivalenceClass: "openai:gpt-5.5",
    effort: codexEffort(ALL_EFFORTS),
    contextTokens: 1_050_000,
    selectable: false,
    successor: "gpt-6.1-sol",
  }),
  // Retired from the picker; still accepted so persisted GPT-5.6 Sol turns replay.
  nativeRow({
    id: "gpt-5.6-sol",
    provider: "codex",
    displayName: "GPT-5.6 Sol",
    equivalenceClass: "openai:gpt-5.6-sol",
    effort: codexEffort(ALL_EFFORTS),
    contextTokens: 1_050_000,
    selectable: false,
    successor: "gpt-6.1-sol",
  }),
  // GPT-6.1 Terra needs Codex CLI >= 0.159.0 in every Codex runtime — see
  // sandbox/image/manifest.ts SANDBOX_CODEX_VERSION.
  nativeRow({
    id: "gpt-6.1-terra",
    provider: "codex",
    displayName: "GPT-6.1 Terra",
    equivalenceClass: "openai:gpt-6.1-terra",
    effort: codexEffort(ALL_EFFORTS),
    contextTokens: 1_050_000,
  }),
  // Retired from the picker; still accepted so persisted GPT-5.6 Terra turns replay.
  nativeRow({
    id: "gpt-5.6-terra",
    provider: "codex",
    displayName: "GPT-5.6 Terra",
    equivalenceClass: "openai:gpt-5.6-terra",
    effort: codexEffort(ALL_EFFORTS),
    contextTokens: 1_050_000,
    selectable: false,
    successor: "gpt-6.1-terra",
  }),
  nativeRow({
    id: "gpt-6-luna",
    provider: "codex",
    displayName: "GPT-6 Luna",
    equivalenceClass: "openai:gpt-6-luna",
    effort: codexEffort(ALL_EFFORTS),
    contextTokens: 1_050_000,
  }),
  // Retired from the picker; still accepted so persisted GPT-5.6 Luna turns replay.
  nativeRow({
    id: "gpt-5.6-luna",
    provider: "codex",
    displayName: "GPT-5.6 Luna",
    equivalenceClass: "openai:gpt-5.6-luna",
    effort: codexEffort(ALL_EFFORTS),
    contextTokens: 1_050_000,
    selectable: false,
    successor: "gpt-6-luna",
  }),
  // Retired from the picker (OpenAI deprecated gpt-5.3-codex and retired Codex
  // Spark on 2026-09-14); still accepted so persisted turns replay. Studio never
  // exposed a tier for it: `selectable: []` keeps a supplied effort a caller
  // error. GPT-6 Luna takes over its fast, cheap small-edit slot.
  nativeRow({
    id: "gpt-5.3-codex",
    provider: "codex",
    displayName: "Codex Spark 5.3",
    equivalenceClass: "openai:gpt-5.3-codex",
    effort: codexEffort([]),
    contextTokens: 400_000,
    selectable: false,
    successor: "gpt-6-luna",
  }),

  // ---- OpenCode (native) ----
  // OpenCode rows offer only the tiers OpenRouter runs distinctly for the model;
  // providers/opencode/sandbox-env.ts maps each to its OpenRouter effort.
  // GLM 5.3 runs low, high and max — Extra High is its max, and it has no medium.
  nativeRow({
    id: OPENCODE_GLM_5_3_MODEL_ID,
    provider: "opencode",
    displayName: "GLM 5.3",
    equivalenceClass: "zai:glm-5.3",
    effort: { expression: "cli_flag", selectable: ["low", "high", "xhigh"], whenOmitted: null, fixed: null },
    contextTokens: OPENCODE_GLM_5_3_CONTEXT_WINDOW_TOKENS,
  }),
  // Retired from the picker; still accepted so persisted GLM 5.2 turns at High
  // or Extra High replay — the only two tiers GLM 5.2 runs.
  nativeRow({
    id: "z-ai/glm-5.2",
    provider: "opencode",
    displayName: "GLM 5.2",
    equivalenceClass: "zai:glm-5.2",
    effort: { expression: "cli_flag", selectable: ["high", "xhigh"], whenOmitted: null, fixed: null },
    contextTokens: 1_000_000,
    selectable: false,
    successor: OPENCODE_GLM_5_3_MODEL_ID,
  }),
  // The single fixed-policy row. providers/opencode/adapter.ts pins the variant
  // to `max` for this model id regardless of the requested effort, so its real
  // tier is xhigh whether or not the caller supplied one.
  nativeRow({
    id: "moonshotai/kimi-k3",
    provider: "opencode",
    displayName: "Kimi K3",
    equivalenceClass: "moonshot:kimi-k3",
    effort: { expression: "cli_flag", selectable: [], whenOmitted: "xhigh", fixed: "xhigh" },
    contextTokens: OPENCODE_KIMI_K3_CONTEXT_WINDOW_TOKENS,
  }),

  // ---- Cursor ----
  // Cursor's own agent model. Cursor selects the reasoning behaviour; Studio
  // does not, so its tier is `provider_managed` rather than a Studio tier.
  cursorRow({
    id: "cursor/composer-2.5",
    displayName: "Composer 2.5",
    equivalenceClass: "cursor:composer-2.5",
    effort: cursorTokenEffort("provider_managed"),
    contextTokens: 200_000,
  }),
  // Transparent-route targets. Each encodes `high` in the token. They are listed
  // as Cursor-owned variants of a vendor family, NOT as members of the native
  // equivalence class — that claim requires the evidence gate in evidence.ts.
  cursorRow({
    id: "cursor/claude-opus-4-8-high",
    displayName: "Cursor Opus 4.8 High",
    equivalenceClass: "cursor:claude-opus-4-8-high",
    effort: cursorTokenEffort("high"),
    contextTokens: 1_000_000,
  }),
  cursorRow({
    id: "cursor/claude-opus-5-high",
    displayName: "Cursor Opus 5 High",
    equivalenceClass: "cursor:claude-opus-5-high",
    effort: cursorTokenEffort("high"),
    contextTokens: 1_000_000,
  }),
  cursorRow({
    id: "cursor/claude-fable-5-high",
    displayName: "Cursor Fable 5 High",
    equivalenceClass: "cursor:claude-fable-5-high",
    effort: cursorTokenEffort("high"),
    contextTokens: 1_000_000,
  }),
  cursorRow({
    id: "cursor/claude-sonnet-5-high",
    displayName: "Cursor Sonnet 5 High",
    equivalenceClass: "cursor:claude-sonnet-5-high",
    effort: cursorTokenEffort("high"),
    contextTokens: 1_000_000,
  }),
  cursorRow({
    id: "cursor/gpt-5.5-high",
    displayName: "Cursor GPT-5.5 High",
    equivalenceClass: "cursor:gpt-5.5-high",
    effort: cursorTokenEffort("high"),
    contextTokens: 1_050_000,
  }),
  cursorRow({
    id: "cursor/gpt-5.6-sol-high",
    displayName: "Cursor GPT-5.6 Sol High",
    equivalenceClass: "cursor:gpt-5.6-sol-high",
    effort: cursorTokenEffort("high"),
    contextTokens: 1_050_000,
  }),
  cursorRow({
    id: "cursor/gpt-5.6-terra-high",
    displayName: "Cursor GPT-5.6 Terra High",
    equivalenceClass: "cursor:gpt-5.6-terra-high",
    effort: cursorTokenEffort("high"),
    contextTokens: 1_050_000,
  }),
  cursorRow({
    id: "cursor/gpt-5.6-luna-high",
    displayName: "Cursor GPT-5.6 Luna High",
    equivalenceClass: "cursor:gpt-5.6-luna-high",
    effort: cursorTokenEffort("high"),
    contextTokens: 1_050_000,
  }),
  // A bare token: no tier is encoded, matching the native row's absent tier.
  cursorRow({
    id: "cursor/gpt-5.3-codex",
    displayName: "Cursor Codex Spark 5.3",
    equivalenceClass: "cursor:gpt-5.3-codex",
    effort: cursorTokenEffort(null),
    contextTokens: 400_000,
  }),
  cursorRow({
    id: "cursor/glm-5.2-high",
    displayName: "Cursor GLM 5.2 High",
    equivalenceClass: "cursor:glm-5.2-high",
    effort: cursorTokenEffort("high"),
    contextTokens: 1_000_000,
  }),
  cursorRow({
    id: "cursor/kimi-k3-high",
    displayName: "Cursor Kimi K3 High",
    equivalenceClass: "cursor:kimi-k3-high",
    effort: cursorTokenEffort("high"),
    contextTokens: OPENCODE_KIMI_K3_CONTEXT_WINDOW_TOKENS,
  }),
  // Cursor-exclusive: no native row exists, so there is nothing to be equivalent to.
  cursorRow({
    id: "cursor/gemini-3.8-flash-high",
    displayName: "Gemini 3.8 Flash",
    equivalenceClass: "cursor:gemini-3.8-flash-high",
    effort: cursorTokenEffort("high"),
    contextTokens: 1_048_576,
  }),
  // Retired: Cursor stopped offering the token (gone from `cursor-agent
  // --list-models` by 2026-11-13; a turn on it fails "Cannot use this model").
  // Kept as a replay row so saved picks, schedules and team allowlists naming it
  // run on Gemini 3.8 Flash through `successor`.
  cursorRow({
    id: "cursor/gemini-3.7-flash-high",
    displayName: "Gemini 3.7 Flash",
    equivalenceClass: "cursor:gemini-3.7-flash-high",
    effort: cursorTokenEffort("high"),
    contextTokens: 1_048_576,
    selectable: false,
    successor: "cursor/gemini-3.8-flash-high",
  }),
  cursorRow({
    id: "cursor/gemini-3.1-pro",
    displayName: "Gemini 3.1 Pro",
    equivalenceClass: "cursor:gemini-3.1-pro",
    effort: cursorTokenEffort(null),
    contextTokens: 1_000_000,
  }),
  cursorRow({
    id: "cursor/cursor-grok-4.6-high",
    displayName: "Grok 4.6",
    equivalenceClass: "cursor:cursor-grok-4.6-high",
    effort: cursorTokenEffort("high"),
    contextTokens: 500_000,
  }),
  // High is Cursor's and xAI's default Grok 4.7 tier. 256K is Cursor's standard
  // window (cursor.com/docs/models/grok-4-7): Cursor bills any request above it
  // at 2x, and pre-turn compaction at 0.9x keeps requests under it except when one
  // turn grows past that headroom.
  cursorRow({
    id: "cursor/grok-4.7-high",
    displayName: "Grok 4.7",
    equivalenceClass: "cursor:grok-4.7-high",
    effort: cursorTokenEffort("high"),
    contextTokens: 256_000,
  }),
  // `-max` encodes Cursor's top tier, which Studio calls xhigh.
  cursorRow({
    id: "cursor/glm-5.2-max",
    displayName: "GLM 5.2 Max",
    equivalenceClass: "cursor:glm-5.2-max",
    effort: cursorTokenEffort("xhigh"),
    contextTokens: 1_000_000,
  }),
];

const ROWS_BY_ID: ReadonlyMap<string, CapabilityRow> = new Map(CAPABILITY_ROWS.map((row) => [row.id, row]));

/**
 * Strip a Studio model id to its canonical base so `claude-opus-4-8[1m]` and
 * `claude-opus-4-8-20260201` resolve to the same row. Deliberately identical to
 * the normalization in monitoring/pricing-table.ts and
 * providers/cursor/model-map.ts — a canonical contract that normalized ids
 * differently from its consumers would just be a fourth source of truth.
 */
function normalizeModelId(model: string): string {
  return model
    .trim()
    .toLowerCase()
    .replace(/\[[^\]]*\]$/, "")
    .replace(/-\d{8}$/, "");
}

/**
 * Retired id → the retired id that replaced it in the picker before both moved
 * to one shared successor (Fable 5 → Fable 5.1 → Fable 5.2). The two were never
 * offered together, so a person's saved model toggles speak for at most one.
 */
export const SEQUENTIAL_RETIREMENTS: Readonly<Record<string, string>> = {
  "claude-fable-5": "claude-fable-5-1",
};

/**
 * Whether a retired id's saved toggle entry (or its absence) says nothing about
 * the person's choice, because the other id of its sequential pair speaks for
 * it: the later id when it was saved, otherwise the earlier one (a save from
 * before the later id existed, or neither was ever switched off).
 */
export function isSupersededRetirement(retiredId: string, savedModels: Readonly<Record<string, unknown>>): boolean {
  const later = SEQUENTIAL_RETIREMENTS[retiredId];
  if (later !== undefined) return Object.hasOwn(savedModels, later);
  const replacedEarlier = Object.values(SEQUENTIAL_RETIREMENTS).includes(retiredId);
  return replacedEarlier && !Object.hasOwn(savedModels, retiredId);
}

/**
 * Whether a person's saved model toggles switch `model` off: its own entry says
 * so, or it is the successor of retired rows they switched off. A shared
 * successor stays on while any predecessor offered beside the others was on; a
 * sequential pair (`SEQUENTIAL_RETIREMENTS`) counts once. The worker's
 * `isAgentModelEnabledForUser` and the picker (ui/src/lib/agent-model-toggles.ts,
 * pinned by its parity test) apply this one rule, so `run_agent` and provider
 * selection never start a model the picker shows as off.
 */
export function isModelSwitchedOff(savedModels: Readonly<Record<string, unknown>>, model: string): boolean {
  if (savedModels[model] === false) return true;
  const predecessors = CAPABILITY_ROWS.filter(
    (row) => row.successor === model && !isSupersededRetirement(row.id, savedModels),
  );
  return predecessors.length > 0 && predecessors.every((row) => savedModels[row.id] === false);
}

/** The selectable id that replaced a retired one, or null when `model` is not a retired row with a successor. */
export function successorModelId(model: string): string | null {
  return ROWS_BY_ID.get(model)?.successor ?? null;
}

/**
 * The model a new turn runs for a stored or requested id: a retired row's
 * successor, otherwise the id unchanged. One way only — a successor never maps
 * back, and replay-only rows without a successor keep their own id.
 */
export function runnableModelId(model: string): string {
  return successorModelId(model) ?? model;
}

/** The catalog row for a Studio model id, or null when the id is not in the catalog. */
export function capabilityRow(model: string): CapabilityRow | null {
  const exact = ROWS_BY_ID.get(model);
  if (exact) return exact;
  const normalized = normalizeModelId(model);
  return CAPABILITY_ROWS.find((row) => normalizeModelId(row.id) === normalized) ?? null;
}

const ROWS_BY_EXECUTION_TOKEN: ReadonlyMap<string, CapabilityRow> = new Map(
  CAPABILITY_ROWS.map((row) => [`${row.provider}\u0000${row.token}`, row]),
);

/**
 * The row that would execute a provider + token pair, or null when the current
 * catalog offers no such row.
 *
 * Lookup is by the token the adapter actually sends, not by the Studio id,
 * because that is the half a persisted decision records in `effective`. Going
 * back the other way — rebuilding an id from a token — would mean re-deriving
 * the `cursor/` namespace by hand at the reader, which is exactly the kind of
 * second source of truth `normalizeModelId`'s comment warns about. Keyed on
 * provider as well as token so a native id can never answer for a Cursor one.
 */
export function capabilityRowForExecutionToken(provider: AgentProviderId, token: string): CapabilityRow | null {
  return ROWS_BY_EXECUTION_TOKEN.get(`${provider}\u0000${token}`) ?? null;
}

/**
 * The tier a row ACTUALLY runs at for a given request. A fixed policy wins over
 * the request; an omitted effort resolves to the row's declared physical
 * default, never to an assumed "high".
 */
export function effectiveEffortFor(row: CapabilityRow, requested: StudioEffort | null): EffectiveEffort {
  if (row.effort.fixed !== null) return row.effort.fixed;
  if (requested === null) return row.effort.whenOmitted;
  return requested;
}

/**
 * The tier this model RUNS on its own, when it has no separate effort argument:
 * Studio pins it (`effort.fixed` — Kimi K3 is xhigh whatever it is handed) or the
 * tier lives in the model token itself (`token_encoded` — Gemini 3.8 Flash runs
 * high). `null` = the model takes a tier as an argument, so its tier is a choice.
 *
 * A pinned tier is never a choice the person made, and for these rows it is also
 * the ONLY tier they accept (`acceptsRequestedEffort`): naming anything else is
 * refused before it can mean anything.
 */
export function modelOwnEffort(model: string): StudioEffort | null {
  const effort = capabilityRow(model)?.effort;
  if (!effort) return null;
  if (effort.fixed !== null) return effort.fixed;
  if (effort.expression !== "token_encoded") return null;
  const encoded = effort.whenOmitted;
  return encoded === null || encoded === "provider_managed" ? null : encoded;
}

/**
 * Whether this row can honour the requested effort.
 *
 * The test is "does this provably run a DIFFERENT tier than the caller asked
 * for", not "is this tier in the picker". The distinction is load-bearing,
 * because the client attaches an effort to every request it sends — see
 * `sendMessage` in ui/src/api/agent-session.ts, which only maps fixed policies
 * and otherwise forwards the user's last selection whatever the model. Refusing
 * every unpickable tier would therefore reject ordinary Cursor and Codex Spark
 * turns that run exactly what was asked.
 *
 * So:
 * - a fixed policy accepts only its pinned tier (asking for anything else is a
 *   request for a tier that will not run);
 * - a selectable tier is accepted;
 * - a token-encoded tier is accepted when it MATCHES what the token runs —
 *   `cursor/...-high` genuinely does run high, so accepting "high" states the
 *   truth, while "low" is refused;
 * - a row with no Studio-comparable tier accepts omission/provider-managed
 *   defaults only. If the adapter would forward a supplied Studio effort, the
 *   pair is not inert and must be refused before provider execution.
 */
export function acceptsRequestedEffort(row: CapabilityRow, requested: StudioEffort | null): boolean {
  if (requested === null) return true;
  if (row.effort.fixed !== null) return requested === row.effort.fixed;
  if (row.effort.selectable.includes(requested)) return true;
  if (row.effort.expression === "token_encoded") return requested === row.effort.whenOmitted;
  return row.effort.whenOmitted === "provider_managed";
}

/**
 * The highest tier at or below `effort` that the model offers to choose, or
 * null when it offers none there.
 *
 * Only for lowering: the free trial's ceiling lowers a tier to one the model
 * runs (GLM 5.3 has no Medium, so the trial's Medium is Low there, #2988). A
 * saved or requested tier the model does not run is never moved UP, and is not
 * moved at all outside the trial: it is refused, and the person picks again.
 * A row with nothing selectable (a pinned or token-encoded tier) answers null.
 */
export function offeredEffortAtOrBelow(model: string, effort: StudioEffort): StudioEffort | null {
  const row = capabilityRow(runnableModelId(model));
  if (!row) return null;
  const rank = (tier: StudioEffort) => ALL_EFFORTS.indexOf(tier);
  const below = row.effort.selectable.filter((tier) => rank(tier) <= rank(effort));
  return below.sort((a, b) => rank(a) - rank(b)).at(-1) ?? null;
}

/**
 * sha256 of the serialized rows, computed rather than pinned.
 *
 * A hand-pasted digest only asked a human to remember to bump the revision, and
 * nothing failed if they pasted the new digest and left the revision alone —
 * which is exactly the case that makes a stale persisted decision look current.
 * Deriving both from the rows removes the discipline: change a row and the
 * revision changes with it, so a decision resolved under the old rows no longer
 * matches and is correctly seen as stale.
 *
 * The generated UI catalog's `--check` cannot cover this: it only sees the
 * display projection, so a change to a row's tools, harness, billing identity,
 * or runtime requirement would leave those bytes untouched.
 */
export const CATALOG_ROWS_DIGEST = createHash("sha256").update(JSON.stringify(CAPABILITY_ROWS)).digest("hex");

/** Date stamp plus row content, so a row edit cannot reuse a revision. */
export const CATALOG_REVISION = `${CATALOG_REVISION_DATE}+${CATALOG_ROWS_DIGEST.slice(0, 12)}`;
