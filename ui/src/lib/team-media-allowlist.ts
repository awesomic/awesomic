import { IMAGE_MODELS } from "./image-models";
import { VIDEO_MODELS } from "./video-models";

/**
 * The team's IMAGE and VIDEO model allowlists, as the media pickers read them.
 *
 * The UI mirror of
 * `worker-engine/src/agent/model-capabilities/team-media-allowlist.ts`, and the
 * sibling of `team-model-allowlist.ts` for text. It exists for ONE reason: to
 * stop a picker from offering a model the team's owner has forbidden, so a
 * person does not choose it, start a generation, and only then be told no.
 *
 * It is NOT an authorization boundary and must never be treated as one. The
 * boundary is the worker's check immediately before the provider submit
 * (`video-generation-worker.ts`), which refuses before any spend, plus the
 * sandbox broker's admission for the agent's own image tools.
 *
 * Because it is only a convenience, every uncertain case fails OPEN — a
 * complete picker and a clear server refusal, never an empty picker a person
 * cannot act on. `undefined` means "not loaded", `null`/empty/malformed mean no
 * restriction, and an allowlist naming only retired ids is ignored rather than
 * filtering the picker to nothing.
 *
 * The two categories are INDEPENDENT. A team that restricted its images has
 * said nothing about video, so each list is read and edited on its own — the
 * same separation the two database columns carry.
 */
export type TeamMediaAllowlist = readonly string[] | null;

/** Which media catalog a call is about. Mirrors the server's `MediaModelKind`. */
export type MediaModelKind = "image" | "video";

const IMAGE_CATALOG_IDS: readonly string[] = IMAGE_MODELS.map((model) => model.id);
const VIDEO_CATALOG_IDS: readonly string[] = VIDEO_MODELS.map((model) => model.id);

/** The catalog ids for one media category, in catalog order. */
export function mediaCatalogIds(kind: MediaModelKind): readonly string[] {
  return kind === "image" ? IMAGE_CATALOG_IDS : VIDEO_CATALOG_IDS;
}

/**
 * Parse a stored/wire value into an allowlist.
 *
 * Lenient about shape, strict about meaning — the same trade the server makes:
 * a value that is not a usable array reads as "no allowlist", never as an
 * allowlist of nothing.
 */
export function parseTeamMediaAllowlist(raw: unknown): TeamMediaAllowlist {
  if (!Array.isArray(raw)) return null;
  const entries = raw.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
  const unique = [...new Set(entries.map((entry) => entry.trim()))];
  return unique.length > 0 ? unique : null;
}

/**
 * The allowlist to actually filter a picker with.
 *
 * Returns `null` (no filtering) when the allowlist would leave the picker
 * empty, which is the one case where honouring it would strand the user.
 */
export function effectiveTeamMediaAllowlist(raw: unknown, kind: MediaModelKind): TeamMediaAllowlist {
  const allowlist = parseTeamMediaAllowlist(raw);
  if (allowlist === null) return null;
  const matchesCatalog = mediaCatalogIds(kind).some((id) => allowlist.includes(id));
  return matchesCatalog ? allowlist : null;
}

/** Whether the team permits this model. A `null` allowlist permits every model. */
export function isMediaModelAllowedByTeam(allowlist: TeamMediaAllowlist, modelId: string): boolean {
  if (allowlist === null) return true;
  return allowlist.includes(modelId);
}

/** Catalog models this allowlist permits, in catalog order. `null` permits all of them. */
export function allowedMediaCatalogIds(allowlist: TeamMediaAllowlist, kind: MediaModelKind): readonly string[] {
  const catalog = mediaCatalogIds(kind);
  if (allowlist === null) return catalog;
  return catalog.filter((id) => allowlist.includes(id));
}

/**
 * Ids the owner allowed that this catalog no longer offers.
 *
 * They have no label, so the settings panel cannot draw a row for them — but
 * they must survive every save. Dropping them would quietly delete an owner's
 * configuration the first time they toggled something unrelated.
 */
export function retiredAllowedMediaIds(allowlist: TeamMediaAllowlist, kind: MediaModelKind): readonly string[] {
  if (allowlist === null) return [];
  const catalog = mediaCatalogIds(kind);
  return allowlist.filter((id) => !catalog.includes(id));
}

/**
 * What to save after the owner flips one media model on or off.
 *
 * Returns `null` — the permissive default — when the result is the entire
 * catalog and nothing retired is being held, so an owner who re-enables
 * everything ends up back at "no restriction" instead of a frozen list that
 * silently has to be maintained as the catalog grows.
 */
export function mediaAllowlistAfterToggle(
  allowlist: TeamMediaAllowlist,
  kind: MediaModelKind,
  modelId: string,
  allowed: boolean,
): TeamMediaAllowlist {
  const catalog = mediaCatalogIds(kind);
  const current = allowedMediaCatalogIds(allowlist, kind);
  const retired = retiredAllowedMediaIds(allowlist, kind);
  const nextCatalog = allowed
    ? catalog.filter((id) => current.includes(id) || id === modelId)
    : current.filter((id) => id !== modelId);
  if (nextCatalog.length === catalog.length && retired.length === 0) return null;
  return [...nextCatalog, ...retired];
}
