// worker-engine/src/agent/model-capabilities/team-model-allowlist.ts
//
// Which models a team's owner permits its members to run.
//
// This is a SPEND control, not an entitlement: it exists so one teammate
// cannot put the most expensive model in the catalog on a runaway research
// turn. That framing decides three things the tests below pin down.
//
// 1. ABSENT AND EMPTY BOTH MEAN "NO RESTRICTION". A team that has never
//    configured an allowlist, and a team whose owner cleared it, both run
//    everything the catalog offers. The opposite reading — empty means nothing
//    is allowed — turns a cleared field into an outage for the whole team, and
//    it is the same failure shape as reading a null spend cap as a cap of zero.
//
// 2. AN OMITTED MODEL IS STILL CHECKED. A turn that names no model runs the
//    provider default, so resolving the default before checking is what stops
//    the allowlist from being bypassed by simply leaving the field out.
//
// 3. A RETRY IS CHECKED TOO. A retry spends money at today's prices, so it is
//    admitted against today's allowlist rather than the one that was in force
//    when its original turn ran. The alternative leaves a permanent bypass:
//    send one turn on an expensive model before the allowlist lands, then
//    retry it forever.
//
// The list holds picker ids as the UI and the wire spell them — `claude-opus-5`,
// `cursor/gemini-3.8-flash-high` — because that is what a person selects and
// what `usage_records.model` later reports. Comparison is exact: this must
// never guess that a near-match was intended. The one widening is the
// catalog's own `successor`: an entry naming a retired picker row also admits
// the row that replaced it, or retiring a model would lock a team out of it.

import { PAID_TIERS } from "@/billing/member-plan-quota.ts";
import type { PgPool } from "@/db/pool.ts";
import { ValidationError } from "@/shared/index.ts";
import { CAPABILITY_ROWS, runnableModelId, successorModelId } from "./catalog.ts";
import { TRIAL_MODEL_POLICY, trialPersonNarrowsSql } from "./trial-model-policy.ts";
import type { AgentProviderId } from "./types.ts";

/** A team's configured allowlist, or null when the team has not set one. */
export type TeamModelAllowlist = readonly string[] | null;

/**
 * Parse whatever storage hands us into an allowlist.
 *
 * Deliberately lenient about SHAPE and strict about MEANING: a malformed value
 * (a string, a number, an object) is read as "no allowlist configured" rather
 * than as an empty allowlist, because a storage or deploy accident must not be
 * able to stop a team from working. A non-string entry inside a real array is
 * dropped for the same reason.
 */
export function parseTeamModelAllowlist(raw: unknown): TeamModelAllowlist {
  if (!Array.isArray(raw)) return null;
  const entries = raw.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
  const unique = [
    ...new Set(
      entries.flatMap((entry) => {
        const id = entry.trim();
        const successor = successorModelId(id);
        return successor ? [id, successor] : [id];
      }),
    ),
  ];
  return unique.length > 0 ? unique : null;
}

/**
 * Narrow the team's allowlist by one member's personal list.
 *
 * The member list can only take models away: the result is the intersection,
 * so an owner can never hand one person a model the team does not allow. A
 * null side places no restriction, so it passes the other side through.
 *
 * The result can be EMPTY — a member restricted to models the team has since
 * stopped allowing. That is kept as "nothing allowed" rather than widened back
 * to the team list, because widening would quietly undo the owner's choice for
 * that person; the refusal says who can fix it.
 */
export function narrowModelAllowlist(team: TeamModelAllowlist, member: TeamModelAllowlist): TeamModelAllowlist {
  if (member === null) return team;
  if (team === null) return member;
  return team.filter((model) => member.includes(model));
}

/** The allowlist one member actually runs under, from the two stored columns. */
export function effectiveModelAllowlist(rawTeam: unknown, rawMember: unknown): TeamModelAllowlist {
  return narrowModelAllowlist(parseTeamModelAllowlist(rawTeam), parseTeamModelAllowlist(rawMember));
}

/** Whether this allowlist permits this model. A null allowlist permits every model. */
export function isModelAllowedForTeam(allowlist: TeamModelAllowlist, model: string | undefined): boolean {
  if (allowlist === null) return true;
  if (model === undefined) return false;
  return allowlist.includes(model);
}

/**
 * Whether this allowlist lets a new turn reach ANY model of one provider.
 *
 * Only selectable rows count: a new turn never runs a replay-only row, so an
 * allowlist naming one opens nothing. A retired id already admits its successor
 * through `parseTeamModelAllowlist`. Provider is matched exactly, so a
 * `cursor/` route to a Claude model does not open the native Claude provider.
 */
export function isProviderAllowedForTeam(allowlist: TeamModelAllowlist, provider: AgentProviderId): boolean {
  if (allowlist === null) return true;
  return CAPABILITY_ROWS.some((row) => row.provider === provider && row.selectable && allowlist.includes(row.id));
}

/**
 * Refuse a turn whose model the team's owner has not permitted.
 *
 * The permitted models are named IN THE MESSAGE, not in the `fields` map.
 * `ValidationError.fields` never reaches the browser — nothing serializes it
 * onto the response and `ui/src/api/client.ts` reads only `message` — so a
 * refusal that put them there would arrive as a bare "not allowed" with no way
 * for the person to act on it. Verified against both sides before writing this.
 *
 * It names EVERY permitted model. An agent reads this refusal too (`run_agent`,
 * a chat it creates) and picks its next model from it; a sample with "and 1
 * more" hid the one it could have picked.
 *
 * It stays a `ValidationError`, which refuses the turn at admission before any
 * credential lookup, sandbox or spend: the same position as the selectable
 * check it follows.
 *
 * `subject` names what would have run when it is not the model the person
 * picked — a Fusion participant or the Fusion judge — so the refusal says which
 * one to change.
 */
export function assertModelAllowedForTeam(
  allowlist: TeamModelAllowlist,
  model: string | undefined,
  subject?: string,
): void {
  if (isModelAllowedForTeam(allowlist, model)) return;
  // Only what a new turn can run; a list of nothing but retired or unknown ids is named as stored.
  const selectable = (allowlist ?? []).filter((id) => CAPABILITY_ROWS.some((row) => row.id === id && row.selectable));
  const permitted = selectable.length > 0 ? selectable : (allowlist ?? []);
  // A list the free trial narrowed refuses a paid model for the trial, not the team.
  const paidOnTrial =
    allowlist !== null &&
    TRIAL_NARROWED.has(allowlist) &&
    (model === undefined || !TRIAL_MODEL_POLICY.models.includes(runnableModelId(model)));
  const reason = paidOnTrial ? "this model is on paid plans" : "this model is not one your team allows";
  const lead = subject ? `${subject}: ${reason}.` : `${reason[0]?.toUpperCase()}${reason.slice(1)}.`;
  const offer = paidOnTrial ? "Your free trial runs" : "Your team's owner permits";
  throw new ValidationError(
    permitted.length > 0
      ? `${lead} ${offer}: ${permitted.join(", ")}.`
      : "Your team's owner has not allowed you any model. Ask them to allow one in the team's settings.",
  );
}

/**
 * One membership's own model list, as every reader must select it.
 *
 * An owner is never limited. The member write clears an owner's list, but a row
 * written before that rule existed can still hold one, and
 * rewriting those rows would be a data migration; so the readers ignore the list
 * for an owner instead. Every SQL that reads `memberships.allowed_agent_models` to
 * decide or show what someone may run selects it through here.
 */
export function memberAllowlistColumnSql(membershipAlias: string): string {
  return `CASE WHEN ${membershipAlias}.role = 'owner' THEN NULL ELSE ${membershipAlias}.allowed_agent_models END`;
}

/**
 * Read the allowlist that applies to one actor.
 *
 * The team is resolved with the same `COALESCE(users.team_id, earliest
 * membership)` expression `billing-service.ts` uses, so the models a person may
 * run and the budget their spend lands against are decided for the SAME team.
 * Resolving them differently is how a person ends up permitted to run a model
 * whose cost is charged to a team that never allowed it.
 *
 * A user with no team has no allowlist, which permits everything — a personal
 * workspace has no owner to set team policy. The member's own list is read for
 * that same team and narrows the team list (`narrowModelAllowlist`); an owner's
 * is ignored (`memberAllowlistColumnSql`).
 *
 * `startsTrial` is the server's verdict that this turn starts the person's
 * free trial. The trial row does not exist yet on that turn, so the `on_trial`
 * column alone would not narrow it: the first message would run on a paid
 * model the trial cannot run. The caller passes the verdict, never a guess.
 */
export const TEAM_MODEL_ALLOWLIST_SQL = `
  SELECT t.allowed_agent_models AS allowlist, ${memberAllowlistColumnSql("mm")} AS member_allowlist,
         ${trialPersonNarrowsSql("u.id", 2)} AS on_trial
    FROM users u
    LEFT JOIN teams t
      ON t.id = COALESCE(
           u.team_id,
           (SELECT m.team_id FROM memberships m WHERE m.user_id = u.id ORDER BY m.created_at ASC LIMIT 1)
         )
    LEFT JOIN memberships mm ON mm.team_id = t.id AND mm.user_id = u.id
   WHERE u.id = $1`;

export async function readTeamModelAllowlist(
  pool: Pick<PgPool, "query">,
  actorUserId: string,
  startsTrial = false,
): Promise<TeamModelAllowlist> {
  const result = await pool.query<{ allowlist: unknown; member_allowlist: unknown; on_trial: boolean }>(
    TEAM_MODEL_ALLOWLIST_SQL,
    [actorUserId, [...PAID_TIERS]],
  );
  return narrowForTrial(
    effectiveModelAllowlist(result.rows[0]?.allowlist, result.rows[0]?.member_allowlist),
    result.rows[0]?.on_trial === true || startsTrial,
  );
}

/**
 * A person on a running free trial runs only the trial's models, whatever the
 * team allows (`trial-model-policy.ts`). Narrowed here, in the two reads every
 * door uses, so no door has to remember it.
 *
 * The trial's own check travels in the allowlist's round trip: the chat's
 * mention candidates have a constant query budget, and a second read for the
 * trial would break it.
 */
function narrowForTrial(allowlist: TeamModelAllowlist, onTrial: boolean): TeamModelAllowlist {
  if (!onTrial) return allowlist;
  const narrowed = narrowModelAllowlist(allowlist, [...TRIAL_MODEL_POLICY.models]) ?? [];
  TRIAL_NARROWED.add(narrowed);
  return narrowed;
}

/** Lists `narrowForTrial` returned, so a refusal can say "paid plans" rather than blame the team. */
const TRIAL_NARROWED = new WeakSet<readonly string[]>();

/** The same read keyed directly on a team id, narrowed for one member when one is named. */
export const TEAM_MODEL_ALLOWLIST_BY_TEAM_SQL = `
  SELECT t.allowed_agent_models AS allowlist, ${memberAllowlistColumnSql("mm")} AS member_allowlist,
         ${trialPersonNarrowsSql("$2", 3)} AS on_trial
    FROM teams t
    LEFT JOIN memberships mm ON mm.team_id = t.id AND mm.user_id = $2
   WHERE t.id = $1`;

/**
 * Read a team's allowlist by team id.
 *
 * Preferred wherever the caller already holds an authoritative team, because it
 * cannot be wrong: a scheduled run carries a NOT NULL `team_id` while its
 * `created_by` is nullable, so resolving that schedule's policy through its
 * creator would silently skip the control for any row whose creator is gone.
 * The creator, when there is one, still narrows it with their own list.
 */
export async function readTeamModelAllowlistForTeam(
  pool: Pick<PgPool, "query">,
  teamId: string,
  memberUserId: string | null,
  startsTrial = false,
): Promise<TeamModelAllowlist> {
  const result = await pool.query<{ allowlist: unknown; member_allowlist: unknown; on_trial: boolean }>(
    TEAM_MODEL_ALLOWLIST_BY_TEAM_SQL,
    [teamId, memberUserId, [...PAID_TIERS]],
  );
  return narrowForTrial(
    effectiveModelAllowlist(result.rows[0]?.allowlist, result.rows[0]?.member_allowlist),
    result.rows[0]?.on_trial === true || startsTrial,
  );
}
