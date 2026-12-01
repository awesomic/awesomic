import { AGENT_MODEL_OPTIONS, RETIRED_MODEL_SUCCESSORS } from "./agent-models";

/**
 * The team's model allowlist, as the model picker reads it.
 *
 * This is the UI mirror of
 * `worker-engine/src/agent/model-capabilities/team-model-allowlist.ts`, and it
 * exists for ONE reason: to stop the picker from offering a model the team's
 * owner has forbidden, so a person does not choose it, send a turn, and only
 * then be told no.
 *
 * It is NOT an authorization boundary and must never be treated as one. The
 * boundary is `assertModelAllowedForTeam` at turn admission, which refuses
 * before any credential, sandbox, or spend. That distinction matters here
 * because the sibling `agent-model-toggles.ts` carries the same warning about
 * a different mechanism, and the two are easy to confuse: those are a PER-USER
 * visibility preference, these are TEAM policy set by the owner.
 *
 * Because it is only a convenience, every uncertain case fails OPEN — a
 * complete picker and a clear server refusal, never an empty picker a person
 * cannot act on:
 *
 *   - `undefined` (a response that did not carry the field, such as an avatar
 *     update) means "not loaded", not "nothing allowed".
 *   - `null` or a malformed value means no restriction, which is how the
 *     server reads them. An EMPTY list reaches the picker only when a member's
 *     own list no longer overlaps the team's; the server then refuses every
 *     model with a message naming who can fix it, so the picker stays full
 *     rather than empty. Availability decisions (Your subscriptions) read it
 *     through `parseMemberModelAllowlist` instead, as nothing allowed.
 *   - An allowlist naming only ids this catalog no longer has would filter the
 *     picker to nothing, so it is ignored instead. `normalizeAgentModelToggles`
 *     repairs an all-disabled state for the same reason.
 */
export type TeamModelAllowlist = readonly string[] | null;

/**
 * Parse a stored/wire value into an allowlist.
 *
 * Lenient about shape, strict about meaning — the same trade the server makes:
 * a value that is not a usable array reads as "no allowlist", never as an
 * allowlist of nothing.
 */
export function parseTeamModelAllowlist(raw: unknown): TeamModelAllowlist {
  if (!Array.isArray(raw)) return null;
  const entries = raw.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
  // A retired entry also admits its successor, exactly as the server reads it.
  const unique = [
    ...new Set(
      entries.flatMap((entry) => {
        const id = entry.trim();
        const successor = RETIRED_MODEL_SUCCESSORS.get(id);
        return successor ? [id, successor] : [id];
      }),
    ),
  ];
  return unique.length > 0 ? unique : null;
}

/**
 * Parse `teamAllowedAgentModels` for a decision about what this member can run.
 *
 * The server sends the team list already narrowed by the member's own
 * (`effectiveModelAllowlist`), so an empty array here is a real answer — the
 * two lists no longer overlap and every turn is refused — not a malformed
 * value. Reading it as "no restriction" would report a provider as ready
 * while every turn fails. Everything else reads as `parseTeamModelAllowlist`.
 */
export function parseMemberModelAllowlist(raw: unknown): TeamModelAllowlist {
  if (Array.isArray(raw) && raw.length === 0) return [];
  return parseTeamModelAllowlist(raw);
}

/**
 * The allowlist to actually filter the picker with.
 *
 * Returns `null` (no filtering) when the allowlist would leave the picker
 * empty, which is the one case where honouring it would strand the user.
 */
export function effectiveTeamModelAllowlist(raw: unknown): TeamModelAllowlist {
  const allowlist = parseTeamModelAllowlist(raw);
  if (allowlist === null) return null;
  const matchesCatalog = AGENT_MODEL_OPTIONS.some((option) => allowlist.includes(option.id));
  return matchesCatalog ? allowlist : null;
}

/** Whether the team permits this model. A `null` allowlist permits every model. */
export function isModelAllowedByTeam(allowlist: TeamModelAllowlist, modelId: string): boolean {
  if (allowlist === null) return true;
  return allowlist.includes(modelId);
}

/**
 * Whether the team permits ANY model of one provider.
 *
 * A personal Claude or Codex connection is only worth anything if a turn can
 * actually reach that provider, and a team whose owner allowed no model of it
 * has closed that door for every member. Answering per provider — rather than
 * per model — is what lets the subscriptions UI say so BEFORE someone buys a
 * plan and hands over a token.
 *
 * Fails open with the rest of this module: an unrestricted (`null`) allowlist
 * permits the provider, because an uncertain policy must never invent a block
 * the server would not enforce.
 */
export function isProviderAllowedByTeam(allowlist: TeamModelAllowlist, provider: string): boolean {
  if (allowlist === null) return true;
  return AGENT_MODEL_OPTIONS.some((option) => option.provider === provider && allowlist.includes(option.id));
}

const CATALOG_IDS: readonly string[] = AGENT_MODEL_OPTIONS.map((option) => option.id);

/** Catalog models this allowlist permits, in catalog order. `null` permits all of them. */
export function allowedCatalogModelIds(allowlist: TeamModelAllowlist): readonly string[] {
  if (allowlist === null) return CATALOG_IDS;
  return CATALOG_IDS.filter((id) => allowlist.includes(id));
}

/**
 * Ids the owner allowed that this catalog no longer offers.
 *
 * They have no label or provider, so the settings panel cannot draw a row for
 * them — but they must survive every save. Dropping them would quietly delete
 * an owner's configuration the first time they toggled something unrelated.
 *
 * A retired id with a successor is not one of them: its successor's row
 * already stands for it, so the next save stores the successor instead.
 * Holding it too would re-admit the successor on every read, and switching
 * that row off could never stick.
 */
export function retiredAllowedModelIds(allowlist: TeamModelAllowlist): readonly string[] {
  if (allowlist === null) return [];
  return allowlist.filter((id) => !CATALOG_IDS.includes(id) && !RETIRED_MODEL_SUCCESSORS.has(id));
}

/**
 * What to save after the owner flips one model on or off.
 *
 * Returns `null` — the permissive default — when the result is the entire
 * catalog and nothing retired is being held, so an owner who re-enables
 * everything ends up back at "no restriction" instead of a frozen list that
 * silently has to be maintained as the catalog grows.
 */
export function allowlistAfterToggle(
  allowlist: TeamModelAllowlist,
  modelId: string,
  allowed: boolean,
): TeamModelAllowlist {
  return allowlistAfterToggleWithin(allowlist, CATALOG_IDS, modelId, allowed);
}

/**
 * The one toggle rule, for the team list (offered: the whole catalog) and for one
 * member's list (offered: what the team allows). Only offered models move; every
 * other id the list holds survives the save — a retired id, or a member's model
 * the team has switched off for now — and the list clears to `null` once every
 * offered model is on and no retired id is held. An id with a successor is not
 * held, as in `retiredAllowedModelIds`.
 */
function allowlistAfterToggleWithin(
  allowlist: TeamModelAllowlist,
  offered: readonly string[],
  modelId: string,
  allowed: boolean,
): TeamModelAllowlist {
  const current = allowlist === null ? offered : offered.filter((id) => allowlist.includes(id));
  const held =
    allowlist === null ? [] : allowlist.filter((id) => !offered.includes(id) && !RETIRED_MODEL_SUCCESSORS.has(id));
  const next = allowed
    ? offered.filter((id) => current.includes(id) || id === modelId)
    : current.filter((id) => id !== modelId);
  // Once every offered model is on, a model the team has switched off adds nothing
  // (`null` already follows the team), so only a retired id keeps the list.
  if (next.length === offered.length && retiredAllowedModelIds(allowlist).length === 0) return null;
  return [...next, ...held];
}

/**
 * The catalog models one member may run: what the team allows, narrowed by
 * their own list. Mirrors `narrowModelAllowlist` on the server — a member list
 * can only take models away, so an id the team does not allow is never offered.
 */
export function allowedMemberModelIds(member: TeamModelAllowlist, team: TeamModelAllowlist): readonly string[] {
  const offered = allowedCatalogModelIds(team);
  return member === null ? offered : offered.filter((id) => member.includes(id));
}

/**
 * What to save for one member after the owner flips one of their models.
 *
 * The team-list rule over what the team allows: `null` — no personal restriction —
 * once every model the team allows is back on (a frozen full list would silently
 * withhold every model the team allows later). Until then, an id the catalog has
 * retired, or a model the team has switched off for now, survives every save.
 */
export function memberAllowlistAfterToggle(
  member: TeamModelAllowlist,
  team: TeamModelAllowlist,
  modelId: string,
  allowed: boolean,
): TeamModelAllowlist {
  return allowlistAfterToggleWithin(member, allowedCatalogModelIds(team), modelId, allowed);
}

/**
 * The Models label on a member's row: "All models", or how many of the
 * team's models this person may run ("9 of 16"). The denominator is the team
 * list, because that is everything the owner could switch on for them.
 */
export function memberModelsLabel(member: TeamModelAllowlist, team: TeamModelAllowlist | undefined): string {
  if (member === null) return "All models";
  if (team === undefined) return "Limited";
  return `${allowedMemberModelIds(member, team).length} of ${allowedCatalogModelIds(team).length}`;
}
