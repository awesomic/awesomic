// worker-engine/src/agent/model-capabilities/team-media-allowlist.ts
//
// Which IMAGE and VIDEO models a team's owner permits its members to run.
//
// The sibling of `team-model-allowlist.ts`, which governs text models, and it
// keeps that module's three decisions deliberately: absent and empty both mean
// "no restriction", an omitted model is still checked against the resolved
// default, and a retry is judged against today's policy. Read that file for why
// each of those is the safe direction; they are not re-argued here.
//
// What is NEW here, and the reason this is a separate module rather than a
// second call into the text one:
//
// 1. THREE CATEGORIES, THREE INDEPENDENT DEFAULTS. A team that restricted its
//    text models has said nothing about images. Folding media ids into
//    `allowed_agent_models` would make one owner's text policy silently forbid
//    every image and video model the moment this shipped — punishing exactly
//    the teams careful enough to configure a spend control. Each category
//    carries its own nullable column and its own permissive default.
//
// 2. TEAM IS A CEILING; A PROJECT MAY ONLY NARROW IT. Video Studio already has
//    a durable per-project control (`video_projects.excluded_video_models`,
//    enforced in `video-studio/job-actions.ts` before a paid submission). That
//    control is kept, not replaced. The effective permission is
//
//        team allows model  AND  project does not exclude model
//
//    so a project member can never widen what the owner permitted, and an owner
//    tightening the team ceiling immediately narrows every project under it.
//    Deny always wins, which is the simplest rule to hold in your head and the
//    only one where the two controls cannot contradict each other.
//
// 3. THE TEAM REASON IS REPORTED FIRST. When both policies forbid a model, the
//    person is told the team owner blocked it. That is the stronger and less
//    locally-changeable cause: telling them "excluded in this project" would
//    send them to edit a project setting that cannot unblock them.

import type { PgPool } from "@/db/pool.ts";
import { ValidationError } from "@/shared/index.ts";

/** A team's configured allowlist for one media category, or null when unset. */
export type TeamMediaAllowlist = readonly string[] | null;

/** The two media categories a team owner can restrict independently. */
export type MediaModelKind = "image" | "video";

/** Both media allowlists as one team's policy. `null` in either means unrestricted. */
export interface TeamMediaPolicy {
  readonly image: TeamMediaAllowlist;
  readonly video: TeamMediaAllowlist;
}

/** The unrestricted policy: what a team that has configured nothing gets. */
export const UNRESTRICTED_TEAM_MEDIA_POLICY: TeamMediaPolicy = { image: null, video: null };

/**
 * Parse whatever storage hands us into one category's allowlist.
 *
 * Lenient about SHAPE and strict about MEANING, for the same reason as the text
 * allowlist: a malformed value (a string, a number, an object) reads as "no
 * allowlist configured" rather than as an empty one, so a storage or deploy
 * accident cannot stop a team from generating anything.
 */
export function parseTeamMediaAllowlist(raw: unknown): TeamMediaAllowlist {
  if (!Array.isArray(raw)) return null;
  const entries = raw.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
  const unique = [...new Set(entries.map((entry) => entry.trim()))];
  return unique.length > 0 ? unique : null;
}

/** Parse a `teams` row's two media columns into one policy. */
export function parseTeamMediaPolicy(row: {
  allowed_image_models?: unknown;
  allowed_video_models?: unknown;
}): TeamMediaPolicy {
  return {
    image: parseTeamMediaAllowlist(row.allowed_image_models),
    video: parseTeamMediaAllowlist(row.allowed_video_models),
  };
}

/** Whether this allowlist permits this model. A null allowlist permits every model. */
export function isMediaModelAllowedForTeam(allowlist: TeamMediaAllowlist, model: string | undefined): boolean {
  if (allowlist === null) return true;
  if (model === undefined) return false;
  return allowlist.includes(model);
}

/**
 * Why a media model may not run, or null when it may.
 *
 * `team` outranks `project` when both forbid it — see decision 3 above.
 */
export type MediaDenialReason = "team" | "project";

/**
 * The one place the team ceiling and the project narrowing are combined.
 *
 * Every paid media egress path resolves permission through this function, so
 * the precedence rule lives in exactly one place and a new door cannot
 * accidentally implement a different one.
 */
export function resolveMediaModelDenial(input: {
  readonly allowlist: TeamMediaAllowlist;
  readonly model: string | undefined;
  readonly projectExclusions?: readonly string[];
}): MediaDenialReason | null {
  if (!isMediaModelAllowedForTeam(input.allowlist, input.model)) return "team";
  if (input.model !== undefined && (input.projectExclusions ?? []).includes(input.model)) return "project";
  return null;
}

/** How many permitted models a refusal names before it stops listing them. */
export const REFUSAL_MEDIA_MODEL_SAMPLE = 6;

function describePermitted(allowlist: TeamMediaAllowlist): string {
  const permitted = allowlist ?? [];
  const named = permitted.slice(0, REFUSAL_MEDIA_MODEL_SAMPLE).join(", ");
  const rest = permitted.length - Math.min(permitted.length, REFUSAL_MEDIA_MODEL_SAMPLE);
  return rest > 0 ? `${named}, and ${rest} more` : named;
}

/**
 * The refusal a person reads when their team's owner has not permitted a model.
 *
 * The permitted models are named IN THE MESSAGE, not in `ValidationError.fields`:
 * nothing serializes `fields` onto the response and `ui/src/api/client.ts` reads
 * only `message`, so putting them there would arrive as a bare "not allowed"
 * that nobody can act on. Same finding as the text allowlist; same choice.
 */
export function teamMediaRefusalMessage(kind: MediaModelKind, allowlist: TeamMediaAllowlist): string {
  return `This ${kind} model is not one your team allows. Your team's owner permits: ${describePermitted(allowlist)}.`;
}

/** The refusal a person reads when the project, not the team, excluded the model. */
export function projectMediaRefusalMessage(kind: MediaModelKind, model: string): string {
  return `${model} is excluded for this video project. Choose an allowed ${kind} model or update the project model policy.`;
}

/**
 * Refuse a media generation whose model the team's owner has not permitted.
 *
 * Stays a `ValidationError` so it refuses at admission — before any credential
 * lookup, sandbox, provider call or spend — which is the whole point of a spend
 * control. Callers that need to distinguish the two causes (to attribute the
 * denial, or to pick a broker rejection code) should use
 * `resolveMediaModelDenial` directly rather than catching this.
 */
export function assertMediaModelAllowedForTeam(
  kind: MediaModelKind,
  allowlist: TeamMediaAllowlist,
  model: string | undefined,
): void {
  if (isMediaModelAllowedForTeam(allowlist, model)) return;
  throw new ValidationError(teamMediaRefusalMessage(kind, allowlist));
}

/**
 * Read one team's media policy.
 *
 * Kept as its own query rather than folded into each caller's SELECT because
 * the worker re-reads it immediately before a provider submit, long after the
 * row that queued the job was read: an owner can tighten policy while a job
 * waits in the queue, and a queue-time check alone would let that job through.
 */
export async function loadTeamMediaPolicy(pool: Pick<PgPool, "query">, teamId: string): Promise<TeamMediaPolicy> {
  const result = await pool.query<{ allowed_image_models: unknown; allowed_video_models: unknown }>(
    `SELECT allowed_image_models, allowed_video_models FROM teams WHERE id = $1::uuid LIMIT 1`,
    [teamId],
  );
  const row = result.rows[0];
  // A team row that cannot be read is NOT treated as "allow everything": that
  // would turn a transient database problem into a bypass of the spend control.
  // It is the caller's job to decide whether a missing team is a 503 or a
  // refusal, so this reports the absence rather than inventing a policy.
  if (!row) throw new ValidationError("team media policy unavailable");
  return parseTeamMediaPolicy(row);
}
