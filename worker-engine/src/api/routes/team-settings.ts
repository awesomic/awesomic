/**
 * Team settings route handlers.
 *
 * GET    /teams/settings              — get team settings (admin/owner)
 * PATCH  /teams/settings              — update team settings (admin/owner)
 * POST   /teams/join-code             — generate join code (admin/owner)
 * DELETE /teams/join-code             — delete join code (admin/owner)
 * GET    /join/:joinCode              — validate join code (public)
 * POST   /join/:joinCode              — accept join code (auth)
 * PATCH  /teams/members/:userId       — update member role and/or model allowlist (admin/owner) or spending limit (owner/platform admin)
 * DELETE /teams/members/:userId       — remove member (admin/owner)
 */

import {
  loadRevocableCustomMcpGrants,
  type RevocableCustomMcpGrant,
  revokeCustomMcpGrants,
} from "@/agent/custom-mcp-oauth.ts";
import {
  type EvictChatSessions,
  evictRemovedTeamMemberChats,
  hasLiveTeamMemberChats,
  hasTeamMemberProjectChats,
  leaveRemovedMemberGroups,
  MemberChatEvictionError,
  type NotifyRemovedChatMember,
  notifyRemovedGroupMemberships,
  type StopProjectPreview,
  TEAM_REMOVAL_PREVIEW_SCOPES,
  type TeamRemovalPreviewScope,
} from "@/api/lib/evict-removed-member-chats.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { moveMemberToGroup, resolveJoinCode } from "@/api/routes/team-groups.ts";
import { jsonResponse } from "@/api/utils.ts";
import { refuseCanary } from "@/auth/canary.ts";
import { type InternalAdmissionMode, requirePublicAdmission } from "@/auth/internal-admission.ts";
import { adoptJoinedTeam } from "@/auth/joined-team.ts";
import type { BillingService, MemberSpendLimit, TeamBudget } from "@/billing/billing-service.ts";
import { startIncludedSeatSync } from "@/billing/included-seat-sync.ts";
import { REMOVAL_REASONS } from "@/billing/team-plan-removal.ts";
import type { BrowserCleanupService } from "@/browser-store/member-cleanup.ts";
import type { PgPool } from "@/db/pool.ts";
import { EFFECTIVE_TEAM_FEATURE_FLAGS_SQL } from "@/marketplace/human-match-flag.ts";
import { ForbiddenError, NotFoundError, ValidationError } from "@/shared/index.ts";
import { setTeamMemberRole } from "@/teams/member-role.ts";

const DOMAIN_REGEX = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const MAX_MONTHLY_USAGE_CAP_USD = 1_000_000;
const DOMAIN_ALLOWLIST_FIELDS = ["domain_allowlist", "domainAllowlist"] as const;
const MAX_USAGE_PER_USER_MONTHLY_USD_FIELDS = ["max_usage_per_user_monthly_usd", "maxUsagePerUserMonthlyUsd"] as const;
const ALLOWED_AGENT_MODELS_FIELDS = ["allowed_agent_models", "allowedAgentModels"] as const;
const ALLOWED_IMAGE_MODELS_FIELDS = ["allowed_image_models", "allowedImageModels"] as const;
const ALLOWED_VIDEO_MODELS_FIELDS = ["allowed_video_models", "allowedVideoModels"] as const;
const NEW_MEMBER_BUDGET_USD_FIELDS = ["new_member_budget_usd", "newMemberBudgetUsd"] as const;
/** Matches the database CHECK on the three `teams.allowed_*_models` columns; refuse here with a readable message. */
const MAX_ALLOWED_AGENT_MODELS = 64;

interface TeamSettingsRow {
  id: string;
  name: string;
  slug: string;
  domain_allowlist: string[] | null;
  join_code: string | null;
  max_usage_per_user_monthly_usd: string | number | null;
  allowed_agent_models: string[] | null;
  allowed_image_models: string[] | null;
  allowed_video_models: string[] | null;
  new_member_budget_usd: string | number | null;
  created_at: Date;
  feature_flags: unknown;
  logo_url: string | null;
}

/** The columns every Team settings answer reads, for GET and for PATCH's RETURNING. */
const TEAM_SETTINGS_COLUMNS_SQL = `id, name, slug, domain_allowlist, join_code, max_usage_per_user_monthly_usd,
       allowed_agent_models, allowed_image_models, allowed_video_models, new_member_budget_usd, created_at, logo_url,
       ${EFFECTIVE_TEAM_FEATURE_FLAGS_SQL} AS feature_flags`;

/**
 * Team settings — including each member's spending limit — belong to the team
 * owner and to a platform admin supporting them. Mirrors `canManageTeamSettings`
 * in the UI, which decides who can open the page at all.
 */
export function canManageTeamSettings(ctx: AuthContext): boolean {
  return ctx.userRole === "admin" || ctx.teamRole === "owner";
}

function requireTeamSettingsManager(ctx: AuthContext): void {
  if (!canManageTeamSettings(ctx)) {
    throw new ForbiddenError("Admin access required");
  }
}

/** A team's admin-set budget on the wire; null when it has none. */
export function toTeamBudgetWire(budget: TeamBudget | null) {
  return budget
    ? { budget_usd: budget.budgetUsd, spent_usd: budget.spentUsd, remaining_usd: budget.remainingUsd }
    : null;
}

/** A member's spending limit on the wire; null when they have none. */
export function toSpendLimitWire(limit: MemberSpendLimit | null) {
  return limit ? { limit_usd: limit.limitUsd, spent_usd: limit.spentUsd, remaining_usd: limit.remainingUsd } : null;
}

/**
 * Validate one `allowed_*_models` field into the value the column stores.
 *
 * The three categories (text, image, video) are independent policies but share
 * one wire contract, so they share one parser: a second copy is a second chance
 * for one category to start accepting `{}` or to drop the de-duplication.
 *
 * An emptied list becomes NULL, never `{}`. The database CHECK forbids the empty
 * array outright, and the reason is the same on both sides: an empty allowlist
 * could be read as "this team may run nothing", which is an outage rather than
 * the permissive default an owner clearing the field actually means.
 */
function parseAllowlistField(raw: unknown, label: string): string[] | null {
  if (raw !== null && !Array.isArray(raw)) {
    throw new ValidationError(`${label} must be an array or null`, { [label]: "must be an array or null" });
  }
  if (!Array.isArray(raw)) return null;
  for (const entry of raw) {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      throw new ValidationError(`${label} entries must be non-empty model ids`, {
        [label]: "entries must be non-empty model ids",
      });
    }
  }
  const unique = [...new Set(raw.map((entry) => (entry as string).trim()))];
  if (unique.length > MAX_ALLOWED_AGENT_MODELS) {
    throw new ValidationError(`${label} must name at most ${MAX_ALLOWED_AGENT_MODELS} models`, {
      [label]: "too many models",
    });
  }
  return unique.length > 0 ? unique : null;
}

/**
 * The new-member budget a PATCH sets: a positive amount up to the member-limit
 * ceiling, rounded to cents, or null for none. Empty is none, like the monthly cap.
 */
export function parseNewMemberBudget(raw: unknown): number | null {
  if (raw === null || raw === "") return null;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw new ValidationError("new_member_budget_usd must be a number or null", {
      new_member_budget_usd: "must be a number or null",
    });
  }
  const budget = Math.round(raw * 100) / 100;
  if (budget <= 0 || budget > MAX_MONTHLY_USAGE_CAP_USD) {
    throw new ValidationError(`new_member_budget_usd must be more than 0 and at most ${MAX_MONTHLY_USAGE_CAP_USD}`, {
      new_member_budget_usd: "out of range",
    });
  }
  return budget;
}

export function parseMoneyOrNull(value: string | number | null): number | null {
  if (value == null) return null;
  const parsed = typeof value === "number" ? value : Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function buildTeamResponse(team: TeamSettingsRow) {
  const raw =
    typeof team.feature_flags === "string"
      ? (() => {
          try {
            return JSON.parse(team.feature_flags) as unknown;
          } catch {
            return {};
          }
        })()
      : team.feature_flags;
  const flags = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  return {
    id: team.id,
    name: team.name,
    slug: team.slug,
    domainAllowlist: team.domain_allowlist ?? [],
    joinCode: team.join_code,
    maxUsagePerUserMonthlyUsd: parseMoneyOrNull(team.max_usage_per_user_monthly_usd),
    // `null`, not `[]`: the two mean different things here — no allowlist runs
    // every catalog model, and the UI has to be able to tell "the owner has not
    // restricted anything" from "the owner restricted it to these". Flattening
    // to `[]` the way `domainAllowlist` does would erase that distinction and
    // read as a team allowed nothing.
    allowedAgentModels: team.allowed_agent_models ?? null,
    // Same `null`-not-`[]` contract as the text list above, per category: the
    // panel has to tell "the owner has not restricted images" from "the owner
    // restricted images to these".
    allowedImageModels: team.allowed_image_models ?? null,
    allowedVideoModels: team.allowed_video_models ?? null,
    createdAt: team.created_at,
    // Custom branding (migration 376); null restores the Awesomic defaults.
    logoUrl: team.logo_url ?? null,
    humanMatch: flags.human_match === true,
    // The one-time spending limit each new member or admin gets when they join
    // (the membership trigger from migration 356 applies it); null for none.
    new_member_budget_usd: parseMoneyOrNull(team.new_member_budget_usd),
  };
}

/** The two roles a member can be given here; anything else is refused. */
function parseMemberRole(raw: unknown): "member" | "owner" {
  const role = typeof raw === "string" ? raw : "";
  if (role !== "member" && role !== "owner") {
    throw new ValidationError("Role must be 'member' or 'owner'", { role: `got "${role}"` });
  }
  return role;
}

function firstPresentField<T extends readonly string[]>(
  obj: Record<string, unknown>,
  fields: T,
): { found: true; value: unknown } | { found: false } {
  for (const field of fields) {
    if (Object.hasOwn(obj, field)) {
      return { found: true, value: obj[field] };
    }
  }
  return { found: false };
}

export function createTeamSettingsHandlers(
  pool: PgPool,
  internalAdmissionMode: InternalAdmissionMode = "public",
  deps: {
    billingService?: Pick<BillingService, "setMemberSpendLimit" | "getTeamMemberSpendLimits" | "getTeamBudgets">;
    evictChatSessions?: EvictChatSessions;
    notifyRemovedChatMember?: NotifyRemovedChatMember;
    stopProjectPreview?: StopProjectPreview;
    /** Stops a removed member's in-app browsers in the team's projects; absent where no browser runs. */
    browser?: BrowserCleanupService;
    /**
     * Books a departed member's seat down to Free at the renewal. Optional so a
     * caller without billing wiring keeps today's removal behaviour instead of
     * failing on a missing dependency.
     */
    teamPlans?: {
      scheduleMemberToFree: (teamId: string, userId: string, reason: string) => Promise<unknown>;
      /** Gives an included seat the removed member held to someone still on the team. */
      syncIncludedSeats?: (teamId: string) => Promise<unknown>;
    };
    /** Provider-side revocation of a departed member's custom-app sign-ins; tests inject a recorder. */
    revokeCustomMcpGrants?: (grants: readonly RevocableCustomMcpGrant[]) => Promise<void>;
  } = {},
) {
  const { billingService } = deps;

  /**
   * The settings answer for GET and PATCH alike, with the team's budget read-only:
   * a platform admin sets it on Admin → Teams.
   */
  async function teamResponse(team: TeamSettingsRow) {
    const budgets = billingService ? await billingService.getTeamBudgets([team.id]) : null;
    return { ...buildTeamResponse(team), team_budget: toTeamBudgetWire(budgets?.get(team.id) ?? null) };
  }

  /**
   * GET /teams/settings
   */
  async function handleGetSettings(_req: Request, ctx: AuthContext): Promise<Response> {
    requireTeamSettingsManager(ctx);

    const result = await pool.query<TeamSettingsRow>(
      `SELECT ${TEAM_SETTINGS_COLUMNS_SQL}
       FROM teams WHERE id = $1`,
      [ctx.teamId],
    );

    const team = result.rows[0];
    if (!team) {
      throw new NotFoundError("Team", ctx.teamId ?? "unknown");
    }

    return jsonResponse({
      team: await teamResponse(team),
    });
  }

  /**
   * PATCH /teams/settings
   */
  async function handleUpdateSettings(req: Request, ctx: AuthContext): Promise<Response> {
    refuseCanary(ctx, "manage_team");
    requireTeamSettingsManager(ctx);

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      throw new ValidationError("Invalid JSON body");
    }

    if (!body || typeof body !== "object") {
      throw new ValidationError("Request body must be a JSON object");
    }
    const obj = body as Record<string, unknown>;

    const setClauses: string[] = [];
    const values: unknown[] = [];
    let paramIndex = 1;

    if ("name" in obj) {
      const name = typeof obj.name === "string" ? obj.name.trim() : "";
      if (!name) {
        throw new ValidationError("Name cannot be empty", { name: "required" });
      }
      setClauses.push(`name = $${paramIndex++}`);
      values.push(name);
    }

    const domainAllowlistField = firstPresentField(obj, DOMAIN_ALLOWLIST_FIELDS);
    if (domainAllowlistField.found) {
      const domains = domainAllowlistField.value;
      if (domains !== null && !Array.isArray(domains)) {
        throw new ValidationError("domainAllowlist must be an array or null");
      }
      if (Array.isArray(domains)) {
        for (const d of domains) {
          if (typeof d !== "string" || !DOMAIN_REGEX.test(d)) {
            throw new ValidationError(`Invalid domain: ${d}`, { domainAllowlist: "invalid domain format" });
          }
        }
      }
      setClauses.push(`domain_allowlist = $${paramIndex++}`);
      values.push(domains);
    }

    const usageCapField = firstPresentField(obj, MAX_USAGE_PER_USER_MONTHLY_USD_FIELDS);
    if (usageCapField.found) {
      const rawCap = usageCapField.value;
      let cap: number | null;
      if (rawCap === null || rawCap === "") {
        cap = null;
      } else if (typeof rawCap === "number" && Number.isFinite(rawCap)) {
        cap = Math.round(rawCap * 100) / 100;
      } else {
        throw new ValidationError("maxUsagePerUserMonthlyUsd must be a positive number or null", {
          maxUsagePerUserMonthlyUsd: "must be a positive number or null",
        });
      }
      if (cap !== null && (cap <= 0 || cap > MAX_MONTHLY_USAGE_CAP_USD)) {
        throw new ValidationError(`maxUsagePerUserMonthlyUsd must be between 0 and ${MAX_MONTHLY_USAGE_CAP_USD}`, {
          maxUsagePerUserMonthlyUsd: "out of range",
        });
      }
      setClauses.push(`max_usage_per_user_monthly_usd = $${paramIndex++}`);
      values.push(cap);
    }

    // The three model-allowlist categories are independent policies with one
    // shared contract: each is owner-only, each stores NULL for "unrestricted",
    // and each is absent from the update unless its field was sent. Text was
    // here first; image and video joined it rather than folding media ids into
    // `allowed_agent_models` — see migration 272 for why that would have
    // forbidden all media to exactly the teams careful enough to restrict text.
    for (const category of [
      { fields: ALLOWED_AGENT_MODELS_FIELDS, label: "allowedAgentModels", column: "allowed_agent_models" },
      { fields: ALLOWED_IMAGE_MODELS_FIELDS, label: "allowedImageModels", column: "allowed_image_models" },
      { fields: ALLOWED_VIDEO_MODELS_FIELDS, label: "allowedVideoModels", column: "allowed_video_models" },
    ] as const) {
      const field = firstPresentField(obj, category.fields);
      if (!field.found) continue;
      // Owner-only, like Human match: this decides what every OTHER member of
      // the team may run, so it is not a setting a member changes for the team.
      if (ctx.teamRole !== "owner") {
        throw new ForbiddenError("Only the team owner can change which models the team may use");
      }
      setClauses.push(`${category.column} = $${paramIndex++}`);
      values.push(parseAllowlistField(field.value, category.label));
    }

    // Who may set a new member's budget is who may set any member's spending
    // limit: the team owner or a platform admin (`requireTeamSettingsManager` above).
    const newMemberBudgetField = firstPresentField(obj, NEW_MEMBER_BUDGET_USD_FIELDS);
    if (newMemberBudgetField.found) {
      setClauses.push(`new_member_budget_usd = $${paramIndex++}`);
      values.push(parseNewMemberBudget(newMemberBudgetField.value));
    }

    const humanMatchField = firstPresentField(obj, ["human_match", "humanMatch"] as const);
    if (humanMatchField.found) {
      if (ctx.teamRole !== "owner") throw new ForbiddenError("Only the team owner can change Human match");
      if (typeof humanMatchField.value !== "boolean") throw new ValidationError("humanMatch must be a boolean");
      setClauses.push(
        `feature_flags = COALESCE(feature_flags, '{}'::jsonb) || jsonb_build_object('human_match', $${paramIndex++}::boolean)`,
      );
      values.push(humanMatchField.value);
    }

    if (setClauses.length === 0) {
      throw new ValidationError("No valid fields to update");
    }

    values.push(ctx.teamId);
    const result = await pool.query<TeamSettingsRow>(
      `UPDATE teams SET ${setClauses.join(", ")}
       WHERE id = $${paramIndex}
       RETURNING ${TEAM_SETTINGS_COLUMNS_SQL}`,
      values,
    );

    const team = result.rows[0];
    if (!team) {
      throw new NotFoundError("Team", ctx.teamId ?? "unknown");
    }

    return jsonResponse({
      team: await teamResponse(team),
    });
  }

  /**
   * POST /teams/join-code
   */
  async function handleGenerateJoinCode(_req: Request, ctx: AuthContext): Promise<Response> {
    refuseCanary(ctx, "manage_team");
    requirePublicAdmission(internalAdmissionMode);
    requireTeamSettingsManager(ctx);

    const result = await pool.query<{ join_code: string }>(
      `UPDATE teams SET join_code = gen_random_uuid()
       WHERE id = $1
       RETURNING join_code`,
      [ctx.teamId],
    );

    const row = result.rows[0];
    if (!row) {
      throw new NotFoundError("Team", ctx.teamId ?? "unknown");
    }

    return jsonResponse({ joinCode: row.join_code });
  }

  /**
   * DELETE /teams/join-code
   */
  async function handleDeleteJoinCode(_req: Request, ctx: AuthContext): Promise<Response> {
    refuseCanary(ctx, "manage_team");
    requireTeamSettingsManager(ctx);

    await pool.query(`UPDATE teams SET join_code = NULL WHERE id = $1`, [ctx.teamId]);

    return jsonResponse({ message: "Join code deleted" });
  }

  /**
   * GET /join/:joinCode (public — no auth required)
   */
  async function handleValidateJoinCode(_req: Request, joinCode: string): Promise<Response> {
    if (internalAdmissionMode === "invite-only") return jsonResponse({ valid: false });
    const target = await resolveJoinCode(pool, joinCode);
    if (!target) {
      return jsonResponse({ valid: false });
    }
    // A group's link names its team and group only: who else is in the team is
    // not for a newcomer whose group may see only their own work.
    if (target.groupName) {
      return jsonResponse({ valid: true, teamName: target.teamName, groupName: target.groupName });
    }
    const count = await pool.query<{ member_count: number }>(
      `SELECT COUNT(*)::integer AS member_count FROM memberships WHERE team_id = $1`,
      [target.teamId],
    );

    return jsonResponse({
      valid: true,
      teamName: target.teamName,
      memberCount: count.rows[0]?.member_count ?? 0,
    });
  }

  /**
   * POST /join/:joinCode (auth required)
   */
  async function handleAcceptJoinCode(_req: Request, ctx: AuthContext, joinCode: string): Promise<Response> {
    refuseCanary(ctx, "manage_team");
    requirePublicAdmission(internalAdmissionMode);
    const target = await resolveJoinCode(pool, joinCode);
    if (!target) {
      throw new NotFoundError("Team", joinCode);
    }

    // Create membership — in the link's group, whose starting budget the new-member
    // trigger applies (migration 368). Someone already in the team keeps their place.
    const inserted = await pool.query(
      `INSERT INTO memberships (user_id, team_id, role, group_id)
       VALUES ($1, $2, 'member', $3::uuid)
       ON CONFLICT (user_id, team_id) DO NOTHING`,
      [ctx.userId, target.teamId, target.groupId],
    );

    await adoptJoinedTeam(pool, ctx.userId, target.teamId);
    startIncludedSeatSync(deps.teamPlans?.syncIncludedSeats, target.teamId);

    return jsonResponse({
      teamId: target.teamId,
      teamName: target.teamName,
      ...((inserted.rowCount ?? 0) === 0 ? { alreadyMember: true } : {}),
    });
  }

  /**
   * PATCH /teams/members/:userId — change a member's role and/or model list, or
   * their spending limit (`spend_limit_usd`: margined dollars, or null to remove
   * it). The spending limit travels alone.
   *
   * The model list (`allowed_agent_models`) is this one member's narrowing of the
   * team's allowlist (`narrowModelAllowlist`), stored with the same parser and the
   * same NULL-not-`[]` contract as the team's.
   */
  async function handleUpdateMember(req: Request, ctx: AuthContext, targetUserId: string): Promise<Response> {
    refuseCanary(ctx, "manage_team");
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      throw new ValidationError("Invalid JSON body");
    }

    if (!body || typeof body !== "object") {
      throw new ValidationError("Request body must be a JSON object");
    }
    const obj = body as Record<string, unknown>;

    const models = firstPresentField(obj, ALLOWED_AGENT_MODELS_FIELDS);
    if (Object.hasOwn(obj, "group_id")) {
      if (Object.keys(obj).length > 1) throw new ValidationError("Change the group in a request of its own");
      return moveMemberToGroup(pool, ctx, targetUserId, obj.group_id);
    }
    if (Object.hasOwn(obj, "spend_limit_usd")) {
      if (Object.hasOwn(obj, "role") || models.found) {
        throw new ValidationError("Change the spending limit in a request of its own");
      }
      return updateMemberSpendLimit(ctx, targetUserId, obj.spend_limit_usd);
    }

    requireTeamSettingsManager(ctx);

    if (targetUserId === ctx.userId) {
      throw new ForbiddenError("Cannot modify your own role");
    }

    const allowedAgentModels = models.found ? parseAllowlistField(models.value, "allowedAgentModels") : undefined;
    // The role is optional only beside a model list; a request naming neither is a
    // role change with no valid role.
    const role = obj.role === undefined && models.found ? undefined : parseMemberRole(obj.role);

    // Check target's current role
    const targetMembership = await pool.query<{ role: string }>(
      `SELECT role FROM memberships WHERE user_id = $1 AND team_id = $2`,
      [targetUserId, ctx.teamId],
    );

    const targetRole = targetMembership.rows[0]?.role;
    if (!targetRole || !ctx.teamId) {
      throw new NotFoundError("Member", targetUserId);
    }

    // Only the team owner can modify other owners' roles
    if (ctx.teamRole !== "owner" && targetRole === "owner") {
      throw new ForbiddenError("Only the team owner can modify owner roles");
    }

    // An owner runs the team's models, as they are never spend-limited: whoever is an
    // owner once this request lands gets no model narrowing. Clearing a stale list (null)
    // stays allowed. Refused before any write, so a combined request changes nothing.
    if ((role ?? targetRole) === "owner" && allowedAgentModels) {
      throw new ValidationError("A team owner's models cannot be limited");
    }

    // Owner can change anyone's role (except their own — checked above)
    if (role !== undefined) {
      await setTeamMemberRole(pool, { teamId: ctx.teamId, userId: targetUserId, role });
    }
    if (allowedAgentModels !== undefined) {
      // Judged again at write time: a promotion landing between the role read above
      // and this write must not leave an owner with a narrowed list.
      const written = await pool.query(
        `UPDATE memberships SET allowed_agent_models = $1
          WHERE user_id = $2 AND team_id = $3 AND ($1::text[] IS NULL OR role <> 'owner')`,
        [allowedAgentModels, targetUserId, ctx.teamId],
      );
      if (written.rowCount === 0) {
        const still = await pool.query(`SELECT 1 FROM memberships WHERE user_id = $1 AND team_id = $2`, [
          targetUserId,
          ctx.teamId,
        ]);
        if (still.rows.length === 0) throw new NotFoundError("Member", targetUserId);
        throw new ValidationError("A team owner's models cannot be limited");
      }
    }

    return jsonResponse({
      message: role !== undefined ? "Role updated" : "Models updated",
      role: role ?? targetRole,
      ...(allowedAgentModels !== undefined ? { allowed_agent_models: allowedAgentModels } : {}),
    });
  }

  async function updateMemberSpendLimit(ctx: AuthContext, targetUserId: string, raw: unknown): Promise<Response> {
    requireTeamSettingsManager(ctx);
    if (targetUserId === ctx.userId) {
      throw new ForbiddenError("Cannot set your own spending limit");
    }
    if (!billingService || !ctx.teamId) {
      throw new ValidationError("Spending limits need billing, which is not configured here");
    }
    if (raw !== null && (typeof raw !== "number" || !Number.isFinite(raw))) {
      throw new ValidationError("spend_limit_usd must be a number or null", {
        spend_limit_usd: "must be a number or null",
      });
    }
    if (typeof raw === "number" && (raw < 0 || raw > MAX_MONTHLY_USAGE_CAP_USD)) {
      throw new ValidationError(`spend_limit_usd must be between 0 and ${MAX_MONTHLY_USAGE_CAP_USD}`, {
        spend_limit_usd: "out of range",
      });
    }
    const limitUsd = raw === null ? null : Math.round(raw * 100) / 100;

    const updated = await billingService.setMemberSpendLimit(ctx.teamId, targetUserId, limitUsd);
    if (!updated) {
      const target = await pool.query<{ role: string }>(
        `SELECT role FROM memberships WHERE user_id = $1 AND team_id = $2`,
        [targetUserId, ctx.teamId],
      );
      if (!target.rows[0]) throw new NotFoundError("Member", targetUserId);
      throw new ValidationError("A team owner's spending cannot be limited");
    }

    const limits = await billingService.getTeamMemberSpendLimits(ctx.teamId, targetUserId);
    return jsonResponse({ spend_limit: toSpendLimitWire(limits.get(targetUserId) ?? null) });
  }

  /**
   * DELETE /teams/members/:userId
   */
  async function handleRemoveMember(_req: Request, ctx: AuthContext, targetUserId: string): Promise<Response> {
    refuseCanary(ctx, "manage_team");
    requireTeamSettingsManager(ctx);

    if (targetUserId === ctx.userId) {
      throw new ForbiddenError("Cannot remove yourself");
    }

    // Check target's current role
    const targetMembership = await pool.query<{ role: string }>(
      `SELECT role FROM memberships WHERE user_id = $1 AND team_id = $2`,
      [targetUserId, ctx.teamId],
    );

    if (!ctx.teamId) throw new NotFoundError("Member", targetUserId);
    const removal = { teamId: ctx.teamId, userId: targetUserId };

    const targetRole = targetMembership.rows[0]?.role;
    if (!targetRole) {
      // The admin's retry after the delete landed but the sweep could not stop a
      // chat or a project preview: the member is gone, those may not be. Finish
      // them; with nothing of theirs left in the team, not found.
      const hasWork = (await hasLiveTeamMemberChats(pool, removal)) || (await hasTeamMemberProjectChats(pool, removal));
      if (!hasWork) throw new NotFoundError("Member", targetUserId);
      return stopRemovedMemberChats(removal, TEAM_REMOVAL_PREVIEW_SCOPES.AllChatProjects);
    }

    // Only the team owner can remove other owners
    if (ctx.teamRole !== "owner" && targetRole === "owner") {
      throw new ForbiddenError("Only the team owner can remove owners");
    }

    // Before the membership goes, and never inside its transaction: a plan-per-member
    // team is still invoiced for this seat until the next renewal, so the seat has
    // to be booked down first. If the booking owner cannot be reached the throw
    // lands here, with the membership untouched — a member who kept their access
    // and their plan beats one removed from the team and still on the bill.
    if (ctx.teamId && deps.teamPlans) {
      await deps.teamPlans.scheduleMemberToFree(ctx.teamId, targetUserId, REMOVAL_REASONS.member_removed);
    }

    // Leaving the team ends every role in its projects (deriveProjectAccessRole),
    // created ones included, so the membership goes first: from then on no new
    // turn of theirs is admitted.
    let leftGroupIds: string[] = [];
    const client = await pool.connect();
    let departedGrants: RevocableCustomMcpGrant[] = [];
    try {
      await client.query("BEGIN");
      await client.query(`DELETE FROM memberships WHERE user_id = $1 AND team_id = $2`, [targetUserId, ctx.teamId]);
      // If removed user's default team matches, clear it
      await client.query(`UPDATE users SET team_id = NULL WHERE id = $1 AND team_id = $2`, [targetUserId, ctx.teamId]);
      // Shares are granted to team members only; a former member keeps none.
      await client.query(
        `DELETE FROM project_collaborators pc
          USING projects p
         WHERE p.id = pc.project_id AND p.team_id = $2 AND pc.user_id = $1`,
        [targetUserId, ctx.teamId],
      );
      leftGroupIds = await leaveRemovedMemberGroups(client, removal);
      // Their sign-ins to the team's custom apps go with the membership; the
      // provider-side grants are revoked best-effort once this has committed.
      departedGrants = await loadRevocableCustomMcpGrants(client, {
        kind: "member",
        teamId: ctx.teamId,
        userId: targetUserId,
      });
      await client.query(
        `DELETE FROM mcp_user_oauth_tokens t
          USING mcp_installations mi
         WHERE mi.id = t.installation_id AND mi.team_id = $2 AND t.user_id = $1`,
        [targetUserId, ctx.teamId],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    if (departedGrants.length > 0) {
      void (deps.revokeCustomMcpGrants ?? revokeCustomMcpGrants)(departedGrants).catch(() => undefined);
    }
    await notifyRemovedGroupMemberships(leftGroupIds, targetUserId, deps.notifyRemovedChatMember);

    if (ctx.teamId) startIncludedSeatSync(deps.teamPlans?.syncIncludedSeats, ctx.teamId);

    // Then one sweep stops the turns already in flight.
    return stopRemovedMemberChats(removal, TEAM_REMOVAL_PREVIEW_SCOPES.LiveChatProjects);
  }

  /**
   * Stops a removed member's live chats and project previews. A chat or preview
   * it cannot stop keeps running — a chat billing the team — until stopped, so
   * the admin gets a 503 that says so; retrying the removal takes the
   * not-a-member branch and finishes it.
   */
  async function stopRemovedMemberChats(
    removal: { teamId: string; userId: string },
    previewScope: TeamRemovalPreviewScope,
  ): Promise<Response> {
    const { failedTaskIds, failedPreviewProjectIds } = await evictRemovedTeamMemberChats(
      pool,
      removal,
      deps.evictChatSessions,
      deps.stopProjectPreview,
      previewScope,
      deps.browser,
    );
    const unstopped = [
      ...(failedTaskIds.length > 0
        ? [failedTaskIds.length === 1 ? "1 running chat" : `${failedTaskIds.length} running chats`]
        : []),
      ...(failedPreviewProjectIds.length > 0
        ? [
            failedPreviewProjectIds.length === 1
              ? "1 project preview"
              : `${failedPreviewProjectIds.length} project previews`,
          ]
        : []),
    ];
    if (unstopped.length > 0) {
      throw new MemberChatEvictionError(
        `Removed from the team, but ${unstopped.join(" and ")} could not be stopped yet. Remove this member again to stop them.`,
      );
    }
    return jsonResponse({ message: "Member removed" });
  }

  return {
    handleGetSettings,
    handleUpdateSettings,
    handleGenerateJoinCode,
    handleDeleteJoinCode,
    handleValidateJoinCode,
    handleAcceptJoinCode,
    handleUpdateMember,
    handleRemoveMember,
  };
}
