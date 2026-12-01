/**
 * What to call the model that ACTUALLY RAN.
 *
 * This is deliberately separate from `normalizeAgentModelId`, and the
 * distinction is the whole point of the module. Those two functions answer
 * different questions:
 *
 * - `normalizeAgentModelId` answers "which picker entry does this correspond
 *   to". Falling back to a default there is reasonable: a picker has to show
 *   something selectable, and a retired id genuinely maps to a nearest pick.
 * - this module answers "what did the user's turn run". There is no reasonable
 *   fallback: substituting a different model's name is not a nearest match, it
 *   is a false statement about what happened.
 *
 * Conflating the two produced a live mislabel. A turn that ran
 * `cursor/composer-2.5` — Cursor's own model, and the worker's Cursor default —
 * was rendered in the transcript as **"GPT-5.6 Terra"**, because Composer is
 * absent from the picker list and the shared normalizer fell through to
 * `DEFAULT_AGENT_MODEL_ID`. Not a missing label: a confident wrong one, naming
 * a different vendor's model.
 *
 * Labels come from the generated capability catalog, which is produced from the
 * worker's canonical row set (`worker-engine/src/agent/model-capabilities/`) and
 * kept current by `bun run models:check-catalog` in CI. That means every token
 * the worker can actually execute has a name here, including the ones the
 * picker deliberately does not offer.
 */

import type { AgentProvider } from "@/api/agent-session";
import catalog from "./generated/model-catalog.json";

export interface RuntimeModelDisplay {
  /** Safe to render. Never another model's name. */
  label: string;
  /** null when the catalog does not know this id — callers must not guess one. */
  provider: AgentProvider | null;
  /** false when the id is not in the catalog; the label is then the raw id. */
  known: boolean;
}

const BY_ID = new Map<string, { displayName: string; provider: string }>(
  catalog.models.map((model) => [model.id, { displayName: model.displayName, provider: model.provider }]),
);

/** The revision of the generated catalog these labels came from. */
export const RUNTIME_MODEL_CATALOG_REVISION = catalog.catalogRevision;

/**
 * Resolve a runtime model id to something truthful to show.
 *
 * An id the catalog does not know renders as itself. A raw id is worse-looking
 * than a friendly name and better than a wrong one: it cannot mislead, and it
 * is a legible bug report when a new token ships before the catalog does.
 */
export function runtimeModelDisplay(modelId: string | undefined | null): RuntimeModelDisplay {
  const id = typeof modelId === "string" ? modelId.trim() : "";
  if (id === "") return { label: "Unknown model", provider: null, known: false };
  const row = BY_ID.get(id);
  if (!row) return { label: id, provider: null, known: false };
  return { label: row.displayName, provider: row.provider as AgentProvider, known: true };
}

/** Convenience for call sites that only render text. */
export function runtimeModelLabel(modelId: string | undefined | null): string {
  return runtimeModelDisplay(modelId).label;
}

/**
 * Claude ids the catalog has retired but historical transcripts still carry.
 * Every other id the old avatar ladder named by hand (`claude-opus-5`,
 * `claude-sonnet-4-6`, `claude-haiku-4-5`) is in the catalog and resolves there.
 */
const RETIRED_CLAUDE_LABELS = new Map<string, string>([
  ["claude-opus-4-8", "Opus 4.8"],
  ["claude-opus-4-7", "Opus 4.7"],
]);

export interface AssistantAvatarModel {
  /** Safe to render. Never another model's name. */
  label: string;
  /** null when nothing here knows the provider — callers must not draw a mark. */
  provider: AgentProvider | null;
}

/**
 * What to call the model that ran, and which provider mark to put beside it.
 *
 * Same rule as the label, applied to the mark: an unknown id gets no provider
 * rather than a guessed one. The catch-all used to ask `modelToProvider`, whose
 * own fallback is `MODELS[0]` — so any id outside the four families below drew
 * the Codex mark regardless of who actually ran the turn. That is the same
 * confident wrong answer this module exists to remove, and a logo is a stronger
 * claim than text: a reader skims the mark and never re-reads the id.
 */
export function assistantAvatarModel(model: string | undefined): AssistantAvatarModel {
  // The generated catalog names every token the worker can actually execute,
  // including the ones the picker deliberately does not offer, so it answers
  // first. The hand-written ladder below used to end at the picker's default
  // option, which meant an id it did not recognise — every `cursor/...` token,
  // for one — was labelled with an unrelated model's name.
  const runtime = runtimeModelDisplay(model);
  if (runtime.known && runtime.provider) return { label: runtime.label, provider: runtime.provider };
  // Retired ids the worker can no longer run, so the generated catalog has
  // dropped them — but old transcripts still carry them, and a turn that really
  // did run Opus 4.7 should keep saying so rather than degrading to "Claude".
  // These names are frozen: a retired model never gets renamed.
  const retired = RETIRED_CLAUDE_LABELS.get(model ?? "");
  if (retired) return { label: retired, provider: "claude" };
  // Family fallbacks, for an id that ships before the catalog regenerates.
  if (model?.startsWith("claude-")) return { label: "Claude", provider: "claude" };
  if (model?.startsWith("gpt-") || model?.startsWith("codex-") || /^o\d(?:-|$)/.test(model ?? "")) {
    return { label: "Codex", provider: "codex" };
  }
  if (model?.startsWith("cursor/")) return { label: runtime.label, provider: "cursor" };
  // Unknown: show the id itself and no mark. A raw id reads worse than a
  // friendly name and is far better than a confident wrong one.
  return { label: runtime.label, provider: null };
}
