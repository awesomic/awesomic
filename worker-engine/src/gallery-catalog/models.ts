/**
 * The closed vocabulary of AI models and agents a trend can name in
 * `gallery_items.models`: every chat model row Studio knows, every image and
 * video generation model, and the four agent harnesses. There is no separate
 * registry — a model added to one of those catalogs is a trend model at once.
 */
import { CAPABILITY_ROWS } from "@/agent/model-capabilities/catalog.ts";
import { IMAGE_GEN_MODELS, VIDEO_GEN_MODELS } from "@/tools/imagegen/model-catalog.ts";

export type TrendModelKind = "agent" | "chat" | "image" | "video";

/** Agent harness ids, as a trend names them. */
export const TREND_HARNESS_IDS = ["claude-code", "codex", "cursor", "opencode"] as const;

/** The most models one trend may name; matches the `gallery_items_models_shape` CHECK. */
export const MAX_TREND_MODELS = 16;

const KIND_BY_ID: ReadonlyMap<string, TrendModelKind> = new Map<string, TrendModelKind>([
  ...TREND_HARNESS_IDS.map((id) => [id, "agent"] as const),
  ...CAPABILITY_ROWS.map((row) => [row.id, "chat"] as const),
  ...IMAGE_GEN_MODELS.map((model) => [model.id, "image"] as const),
  ...VIDEO_GEN_MODELS.map((model) => [model.id, "video"] as const),
]);

/**
 * Spellings recorded elsewhere (agent_sessions.provider, provider-reported
 * usage models) that are not catalog ids themselves. Explicit on purpose: a
 * generic prefix/suffix strip would merge models the catalogs keep apart.
 * `null` drops an id that names no real model.
 */
const TREND_MODEL_ALIASES: Readonly<Record<string, string | null>> = {
  // agent_sessions.provider values.
  claude: "claude-code",
  // Cursor's own router, not a model.
  "cursor/auto": null,
  // The SDK reports the base id; Studio's row carries the 1M-context suffix.
  "claude-opus-4-8": "claude-opus-4-8[1m]",
};

/** The catalog id for a raw model/agent spelling, or null when it names nothing known. */
export function normalizeTrendModelId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (KIND_BY_ID.has(value)) return value;
  return Object.hasOwn(TREND_MODEL_ALIASES, value) ? (TREND_MODEL_ALIASES[value] ?? null) : null;
}

/** What kind of model a catalog id names, or null when unknown. */
export function trendModelKind(id: string): TrendModelKind | null {
  return KIND_BY_ID.get(id) ?? null;
}

const KIND_RANK: Record<TrendModelKind, number> = { agent: 0, chat: 1, image: 2, video: 3 };

/**
 * Turn raw spellings found in a chat (session providers, admitted models,
 * provider-reported usage models) into the stored list: known ids only, agents
 * first, then chat, image and video models, each group in id order, capped.
 */
export function detectedTrendModels(raw: readonly unknown[]): string[] {
  const known = [...new Set(raw.map(normalizeTrendModelId).filter((id): id is string => id !== null))];
  const rank = (id: string) => KIND_RANK[trendModelKind(id) ?? "video"];
  known.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  return known.slice(0, MAX_TREND_MODELS);
}

/**
 * A category guess from detected models, for the author to confirm. Agents
 * never decide it. Video without image → `videos`; image without video and
 * without any chat model → `posters`; anything else → no guess.
 */
export function trendCategoryHint(models: readonly string[]): "videos" | "posters" | null {
  const kinds = new Set(models.map(trendModelKind));
  if (kinds.has("video") && !kinds.has("image")) return "videos";
  if (kinds.has("image") && !kinds.has("video") && !kinds.has("chat")) return "posters";
  return null;
}

/**
 * Normalize a list of raw spellings into stored form: unknown entries dropped,
 * duplicates removed in first-seen order, at most MAX_TREND_MODELS kept.
 */
export function normalizeTrendModels(list: readonly unknown[]): string[] {
  const out: string[] = [];
  for (const raw of list) {
    const id = normalizeTrendModelId(raw);
    if (id && !out.includes(id)) out.push(id);
    if (out.length === MAX_TREND_MODELS) break;
  }
  return out;
}
