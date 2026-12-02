// Shared builder for the authenticated-user response payload.
//
// The same `{ id, email, name, role, avatarUrl, profilePublic, teamId, ... }`
// object was hand-duplicated across six handlers (login/register session,
// GET /auth/me, PATCH /auth/me x2, avatar upload/delete). Each duplicate is a
// place where a new user field (like `profilePublic`, migration 113) silently
// goes missing, making the auth-store drop it on the next response. Centralise
// the shape here so every path returns the same fields.

import { parseStoredAgentModelToggles } from "@/agent/provider-auth/model-toggles.ts";
import { isPlaceholderEmail } from "@/auth/placeholder-email.ts";
import { parseStoredOnboarding } from "@/onboarding/onboarding-state.ts";
import { ValidationError } from "@/shared/errors.ts";

export const USER_PAYLOAD_SQL_COLUMNS =
  "id, email, name, role, avatar_url, profile_public, agent_model_toggles, onboarding, job_title";

/** `users.job_title` cap (migration 374): a label next to the name, not a bio. */
export const USER_JOB_TITLE_MAX_LENGTH = 80;

/**
 * `PATCH /auth/me` `job_title`, parsed once at the route boundary: trimmed, blank clears it
 * (null), longer than {@link USER_JOB_TITLE_MAX_LENGTH} is refused.
 */
export function parseJobTitleInput(raw: unknown): string | null {
  if (raw === null) return null;
  if (typeof raw !== "string") {
    throw new ValidationError("job_title must be a string or null", { job_title: "must be a string or null" });
  }
  const title = raw.trim();
  if (title.length === 0) return null;
  // Code points, as Postgres `char_length` counts them, so an emoji is one character on both sides.
  if (Array.from(title).length > USER_JOB_TITLE_MAX_LENGTH) {
    throw new ValidationError(`job_title must be at most ${USER_JOB_TITLE_MAX_LENGTH} characters`, {
      job_title: `must be at most ${USER_JOB_TITLE_MAX_LENGTH} characters`,
    });
  }
  return title;
}

export interface UserPayloadRow {
  id: string;
  email: string;
  name: string | null;
  role: string;
  avatar_url: string | null;
  /** migration 113 - present on every SELECT that feeds this builder. */
  profile_public?: boolean | null;
  /** migration 177 - required on every SELECT that feeds this builder. */
  agent_model_toggles: unknown;
  onboarding?: unknown;
  /** migration 374 - present on every SELECT that reads USER_PAYLOAD_SQL_COLUMNS. */
  job_title?: string | null;
}

export interface UserPayloadTeam {
  teamId: string | null;
  teamName: string | null;
  teamRole: string | null;
  /**
   * The team's model allowlist (migration 271), `null` when the owner has set
   * none. Omit the key entirely on a path that did not read it: the UI uses
   * this only to hide models the team cannot run from the picker, so "not
   * loaded" must stay distinguishable from "no restriction" and both leave the
   * picker complete. The turn is refused server-side either way — see
   * `agent/model-capabilities/team-model-allowlist.ts`, which is the boundary.
   */
  allowedAgentModels?: string[] | null;
  /**
   * The team's image and video allowlists (migration 272), under the same
   * contract as `allowedAgentModels` above and carried per category: a team
   * that restricted its text models has said nothing about media, so each key
   * is independently absent, `null`, or a list.
   */
  allowedImageModels?: string[] | null;
  allowedVideoModels?: string[] | null;
  /**
   * Whether this team uses per-member agent plans (migration 337), resolved by
   * `isPlanPerMember`. Absent on a path that did not read the column, so the UI
   * can tell "not loaded" from "this team is off" — the same absent-vs-null
   * contract the three allowlists above use. S3's quota gate, S4's write
   * guard and S6's plans API all decide from the same helper, so a team never
   * shows one answer in the UI and another at the gate.
   */
  planPerMember?: boolean;
  /**
   * Whether this user has a Marketplace seat on their current team's connection, so they may send
   * a Talent task. It is the same rule the send check uses, so the UI never offers a send the
   * server would refuse. Absent on a path that did not read it.
   */
  canSendTalentTasks?: boolean;
  /**
   * The team's custom logo URL (migration 376), `null` when the team uses the
   * default Awesomic branding. Absent on a path that did not read it, so the UI
   * keeps its current branding instead of flashing back to the default.
   */
  logoUrl?: string | null;
}

/** Platform-wide facts (not per team, not per person) the signed-in app reads at start. */
export interface UserPayloadPlatform {
  /**
   * The Admin -> Infra Video Studio switch (migration 430), read by `readVideoStudioEnabled`,
   * which answers false when the row or the read is missing. Omit the key on a path that did not
   * read it: the UI treats an absent value as off and carries the last answer over a profile save.
   */
  videoStudioEnabled?: boolean;
}

/**
 * Build the camelCase user payload returned to the UI. `featureFlags` is only
 * included when provided, preserving the existing shape of handlers that omit
 * it (PATCH /auth/me, avatar handlers). `platform` is only included when
 * provided, on the same terms.
 */
export function buildUserPayload(
  row: UserPayloadRow,
  team: UserPayloadTeam,
  featureFlags?: unknown,
  platform?: UserPayloadPlatform,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    id: row.id,
    email: row.email,
    // True while the email is the setup link's `owner@<instance-id>.invalid`: the app hides it and
    // offers to set a real email and password (`POST /auth/me/credentials`).
    email_placeholder: isPlaceholderEmail(row.email),
    name: row.name,
    role: row.role,
    avatarUrl: row.avatar_url,
    // Default true mirrors the migration default: a row read before the column
    // was backfilled (or a NULL from an older path) still presents as public.
    profilePublic: row.profile_public ?? true,
    agentModelToggles: parseStoredAgentModelToggles(row.agent_model_toggles),
    onboarding: parseStoredOnboarding(row.onboarding),
    // Snake_case like the other wire fields new since; the UI client converts it to `jobTitle`.
    job_title: row.job_title ?? null,
    teamId: team.teamId,
    teamName: team.teamName,
    teamRole: team.teamRole,
  };
  if (featureFlags !== undefined) {
    payload.featureFlags = featureFlags;
  }
  if (team.allowedAgentModels !== undefined) {
    payload.teamAllowedAgentModels = team.allowedAgentModels;
  }
  if (team.allowedImageModels !== undefined) {
    payload.teamAllowedImageModels = team.allowedImageModels;
  }
  if (team.allowedVideoModels !== undefined) {
    payload.teamAllowedVideoModels = team.allowedVideoModels;
  }
  if (team.planPerMember !== undefined) {
    payload.teamPlanPerMember = team.planPerMember;
  }
  if (team.canSendTalentTasks !== undefined) {
    payload.canSendTalentTasks = team.canSendTalentTasks;
  }
  if (team.logoUrl !== undefined) {
    payload.teamLogoUrl = team.logoUrl;
  }
  if (platform?.videoStudioEnabled !== undefined) {
    // Snake_case like the other wire fields new since; the UI client converts it to `videoStudioEnabled`.
    payload.video_studio_enabled = platform.videoStudioEnabled;
  }
  return payload;
}
