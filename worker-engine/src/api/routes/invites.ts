/**
 * Invitation route handlers.
 *
 * POST   /teams/:teamId/invites        — create invite (auth)
 * GET    /teams/:teamId/invites        — list pending invites (auth)
 * DELETE /invites/:id                  — revoke invite (auth)
 * GET    /invites/:token/validate      — validate invite link (public)
 * POST   /invites/:token/register      — create invited account + membership (public, token-bound)
 * POST   /invites/:token/accept        — accept invite (auth)
 */

import { recordAccountCreatedConversions, sendAccountCreatedConversions } from "@/ad-conversions/conversions.ts";
import { type AdConversionsConfig, adConversionSenders, NO_AD_CONVERSIONS } from "@/ad-conversions/senders.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import { refuseCanary } from "@/auth/canary.ts";
import { hashPassword, isValidEmail } from "@/auth/helpers.ts";
import type { InternalAdmissionMode } from "@/auth/internal-admission.ts";
import { adoptJoinedTeam } from "@/auth/joined-team.ts";
import { linkMarketingVisitorFromRequest } from "@/auth/marketing-visitor-link.ts";
import { startIncludedSeatSync } from "@/billing/included-seat-sync.ts";
import type { PgPool } from "@/db/pool.ts";
import type { MarketplaceConfig } from "@/marketplace/config.ts";
import { marketingVisitorLinker } from "@/marketplace/marketing-visitor-sync.ts";
import type { OpenAiAdsConfig } from "@/openai-ads/config.ts";
import { openAiAdsLeadSender, recordOpenAiAdsLeadFromRequest } from "@/openai-ads/lead-created.ts";
import { canSeeTeammatesWork } from "@/projects/viewer-scope.ts";
import { ForbiddenError, isValidUUID, NotFoundError, ValidationError } from "@/shared/index.ts";
import { logEvent } from "@/shared/log-events.ts";
import { createLogger } from "@/shared/logger.ts";
import { STEP_STATUS } from "@/shared/message-status.ts";

const log = createLogger("invites");

export interface InviteHandlerOptions {
  /** Re-picks the team's included-seat holders once someone joined (`startIncludedSeatSync`). */
  syncIncludedSeats?: ((teamId: string) => Promise<unknown>) | undefined;
  /** Where the marketing visitor links an invitation records are sent; none without the Marketplace. */
  marketplaceConfig?: MarketplaceConfig | null;
  /** Where a new account's ChatGPT ad click is reported; none without the Conversions API bundle. */
  openAiAdsConfig?: OpenAiAdsConfig | null;
  /** Where a new account is reported as an ad conversion (LinkedIn); no platform when absent. */
  adConversionsConfig?: AdConversionsConfig;
}

export function createInviteHandlers(
  pool: PgPool,
  internalAdmissionMode: InternalAdmissionMode = "public",
  {
    syncIncludedSeats,
    marketplaceConfig = null,
    openAiAdsConfig = null,
    adConversionsConfig = NO_AD_CONVERSIONS,
  }: InviteHandlerOptions = {},
) {
  const linkVisitor = marketingVisitorLinker(marketplaceConfig);
  const sendOpenAiAdsLead = openAiAdsLeadSender(openAiAdsConfig);
  const adConversions = adConversionSenders(adConversionsConfig);
  /**
   * POST /teams/:teamId/invites
   */
  async function handleCreateInvite(req: Request, ctx: AuthContext, teamId: string): Promise<Response> {
    refuseCanary(ctx, "create_invite");
    if (ctx.teamId !== teamId) {
      throw new ForbiddenError("You are not a member of this team");
    }

    // Check that the requesting user has admin or owner role
    const callerMembership = await pool.query<{ role: string }>(
      `SELECT role FROM memberships WHERE user_id = $1 AND team_id = $2`,
      [ctx.userId, teamId],
    );
    const callerRole = callerMembership.rows[0]?.role;
    if (callerRole !== "admin" && callerRole !== "owner") {
      throw new ForbiddenError("Only admins and owners can create invites");
    }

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

    const email = (typeof obj.email === "string" ? obj.email : "").trim().toLowerCase();
    const role = typeof obj.role === "string" ? obj.role : "member";

    if (!isValidEmail(email)) {
      throw new ValidationError("Invalid email format", { email: "must be a valid email" });
    }
    if (role !== "member" && role !== "admin") {
      throw new ValidationError("Role must be 'member' or 'admin'", { role: `got "${role}"` });
    }

    // Prevent inviting with a higher role than your own
    const roleHierarchy: Record<string, number> = { member: 0, admin: 1, owner: 2 };
    if ((roleHierarchy[role] ?? 0) > (roleHierarchy[callerRole] ?? 0)) {
      throw new ForbiddenError("Cannot invite someone with a higher role than your own");
    }

    // Check if already a member
    const existingMember = await pool.query(
      `SELECT 1 FROM memberships tm
       JOIN users u ON tm.user_id = u.id
       WHERE tm.team_id = $1 AND u.email = $2`,
      [teamId, email],
    );
    if (existingMember.rows.length > 0) {
      throw new ValidationError("This user is already a member of the team");
    }

    // Upsert invitation (on conflict with partial index, update)
    const result = await pool.query<{
      id: string;
      email: string;
      token: string;
      expires_at: Date;
    }>(
      `INSERT INTO invitations (team_id, email, role, invited_by)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (team_id, email) WHERE status = 'pending'
       DO UPDATE SET
         token = gen_random_uuid(),
         expires_at = NOW() + INTERVAL '7 days',
         role = EXCLUDED.role
       RETURNING id, email, token, expires_at`,
      [teamId, email, role, ctx.userId],
    );

    const invite = result.rows[0]!;

    return jsonResponse(
      {
        invite: {
          id: invite.id,
          email: invite.email,
          token: invite.token,
          expiresAt: invite.expires_at,
        },
      },
      201,
    );
  }

  /**
   * GET /teams/:teamId/invites
   */
  async function handleListInvites(_req: Request, ctx: AuthContext, teamId: string): Promise<Response> {
    if (ctx.teamId !== teamId) {
      throw new ForbiddenError("You are not a member of this team");
    }

    // Check caller's role to determine whether to include tokens
    const callerMembershipResult = await pool.query<{ role: string }>(
      `SELECT role FROM memberships WHERE user_id = $1 AND team_id = $2`,
      [ctx.userId, teamId],
    );
    const callerListRole = callerMembershipResult.rows[0]?.role;
    const isPrivileged = callerListRole === "admin" || callerListRole === "owner";
    // Pending invites name the people who will join; a member whose team group
    // sees only their own work does not see them.
    if (!(await canSeeTeammatesWork(pool, teamId, ctx))) return jsonResponse({ invites: [] });

    const result = await pool.query<{
      id: string;
      email: string;
      role: string;
      status: string;
      token: string;
      expires_at: Date;
      created_at: Date;
      invited_by_name: string | null;
    }>(
      `SELECT i.id, i.email, i.role, i.status, i.token, i.expires_at, i.created_at,
              u.name AS invited_by_name
       FROM invitations i
       LEFT JOIN users u ON i.invited_by = u.id
       WHERE i.team_id = $1 AND i.status = 'pending'
       ORDER BY i.created_at DESC`,
      [teamId],
    );

    return jsonResponse({
      invites: result.rows.map((row) => ({
        id: row.id,
        email: row.email,
        role: row.role,
        status: row.status,
        ...(isPrivileged ? { token: row.token } : {}),
        expiresAt: row.expires_at,
        createdAt: row.created_at,
        invitedByName: row.invited_by_name,
      })),
    });
  }

  /**
   * DELETE /invites/:id
   */
  async function handleRevokeInvite(_req: Request, ctx: AuthContext, inviteId: string): Promise<Response> {
    const result = await pool.query(
      `UPDATE invitations SET status = 'revoked'
       WHERE id = $1 AND status = 'pending'
       AND (invited_by = $2 OR team_id IN (
         SELECT team_id FROM memberships WHERE user_id = $2 AND role IN ('owner', 'admin')
       ))`,
      [inviteId, ctx.userId],
    );

    if ((result.rowCount ?? 0) === 0) {
      throw new NotFoundError("Invitation", inviteId);
    }

    return jsonResponse({ message: "Invitation revoked" });
  }

  /**
   * GET /invites/:token/validate (PUBLIC — no auth required)
   */
  async function handleValidateInvite(_req: Request, token: string): Promise<Response> {
    if (!isValidUUID(token)) return jsonResponse({ valid: false, reason: "invalid" });
    const result = await pool.query<{
      id: string;
      email: string;
      status: string;
      expires_at: Date;
      team_name: string;
      inviter_name: string | null;
    }>(
      `SELECT i.id, i.email, i.status, i.expires_at,
              t.name AS team_name,
              u.name AS inviter_name
       FROM invitations i
       JOIN teams t ON i.team_id = t.id
       LEFT JOIN users u ON i.invited_by = u.id
       WHERE i.token = $1`,
      [token],
    );

    const invite = result.rows[0];
    if (!invite) {
      return jsonResponse({ valid: false, reason: "invalid" });
    }

    const isExpired = new Date(invite.expires_at) < new Date();
    const valid = invite.status === STEP_STATUS.PENDING && !isExpired;
    const reason = valid ? null : isExpired ? "expired" : invite.status === "revoked" ? "revoked" : "used";

    return jsonResponse({
      valid,
      reason,
      email: invite.email,
      teamName: invite.team_name,
      inviterName: invite.inviter_name,
      expiresAt: invite.expires_at,
    });
  }

  /**
   * POST /invites/:token/register (PUBLIC — the personal token is the credential)
   */
  async function handleRegisterInvite(req: Request, token: string): Promise<Response> {
    // Public Studio keeps its normal signup + accept flow. This route marks the
    // account verified on the inviter's word, so it exists only where the inviter
    // is staff; elsewhere it would let anyone squat a verified account on any email.
    if (internalAdmissionMode !== "invite-only") throw new NotFoundError("Route", "invites.register");
    if (!isValidUUID(token)) throw new ValidationError("This invitation is invalid");
    const obj = await readJsonBody(req);
    const email = (typeof obj.email === "string" ? obj.email : "").trim().toLowerCase();
    const password = typeof obj.password === "string" ? obj.password : "";
    const name = typeof obj.name === "string" ? obj.name.trim() : "";

    if (!isValidEmail(email)) {
      throw new ValidationError("Invalid email format", { email: "must be a valid email" });
    }
    if (password.length < 8) {
      throw new ValidationError("Password must be at least 8 characters", { password: "minimum 8 characters" });
    }
    if (!name) {
      throw new ValidationError("Name is required", { name: "must be a non-empty string" });
    }

    // Reject forged, unavailable, and wrong-email links before paying the
    // password-hash cost. This is only a cheap preflight: the transaction below
    // locks and revalidates the row, so revocation or replay cannot race it.
    const candidateResult = await pool.query<{ email: string; status: string; active: boolean }>(
      `SELECT email, status, expires_at > NOW() AS active
         FROM invitations
        WHERE token = $1`,
      [token],
    );
    const candidate = candidateResult.rows[0];
    if (!candidate) throw new ValidationError("This invitation is invalid");
    if (candidate.email.toLowerCase() !== email) {
      throw new ForbiddenError("This invite was sent to a different email address");
    }
    if (candidate.status !== STEP_STATUS.PENDING) {
      throw new ValidationError(
        candidate.status === "revoked" ? "This invitation was revoked" : "This invitation has already been used",
      );
    }
    if (!candidate.active) throw new ValidationError("This invitation has expired");

    // Keep the row lock short: password hashing does not need database authority.
    const passwordHash = await hashPassword(password);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const inviteResult = await client.query<{
        id: string;
        team_id: string;
        team_name: string;
        email: string;
        role: string;
        status: string;
        active: boolean;
        invited_by: string;
      }>(
        `SELECT i.id, i.team_id, t.name AS team_name, i.email, i.role, i.status,
                i.expires_at > NOW() AS active, i.invited_by
           FROM invitations i
           JOIN teams t ON t.id = i.team_id
          WHERE i.token = $1
          FOR UPDATE OF i`,
        [token],
      );
      const invite = inviteResult.rows[0];
      if (!invite) throw new ValidationError("This invitation is invalid");
      if (invite.email.toLowerCase() !== email) {
        throw new ForbiddenError("This invite was sent to a different email address");
      }
      if (invite.status !== STEP_STATUS.PENDING) {
        throw new ValidationError(
          invite.status === "revoked" ? "This invitation was revoked" : "This invitation has already been used",
        );
      }
      if (!invite.active) throw new ValidationError("This invitation has expired");

      const existing = await client.query(`SELECT 1 FROM users WHERE email = $1`, [email]);
      if (existing.rows.length > 0) {
        throw new ValidationError("An account already exists for this email. Sign in to accept the invitation.");
      }

      const userResult = await client.query<{ id: string; email: string; name: string }>(
        `INSERT INTO users (email, password_hash, name, email_verified)
         VALUES ($1, $2, $3, TRUE)
         RETURNING id, email, name`,
        [email, passwordHash, name],
      );
      const user = userResult.rows[0]!;

      await client.query(
        `INSERT INTO memberships (user_id, team_id, role, invited_by)
         VALUES ($1, $2, $3, $4)`,
        [user.id, invite.team_id, invite.role, invite.invited_by],
      );
      await adoptJoinedTeam(client as unknown as PgPool, user.id, invite.team_id);
      // The account and its ad conversions commit together (`ad-conversions/conversions.ts`).
      await recordAccountCreatedConversions(client, req, user.id, adConversions);

      const consumed = await client.query(
        `UPDATE invitations
            SET status = 'accepted', accepted_at = NOW()
          WHERE id = $1 AND status = 'pending' AND expires_at > NOW()`,
        [invite.id],
      );
      if ((consumed.rowCount ?? 0) !== 1) {
        throw new ValidationError("This invitation is no longer available");
      }

      await client.query("COMMIT");
      log.info("user registered", logEvent("user.registered", { user_id: user.id, team_id: invite.team_id }));
      startIncludedSeatSync(syncIncludedSeats, invite.team_id);
      // Fire-and-forget: attribution never delays or fails the sign-up.
      void linkMarketingVisitorFromRequest(pool, req, user.id, "invite_register", linkVisitor);
      void recordOpenAiAdsLeadFromRequest(pool, req, user.id, sendOpenAiAdsLead);
      void sendAccountCreatedConversions(pool, user.id, adConversions);
      return jsonResponse(
        {
          user,
          teamId: invite.team_id,
          teamName: invite.team_name,
        },
        201,
      );
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      if (error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === "23505") {
        throw new ValidationError("This invitation is no longer available");
      }
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * POST /invites/:token/accept (auth required)
   */
  async function handleAcceptInvite(req: Request, ctx: AuthContext, token: string): Promise<Response> {
    // Look up invite
    const inviteResult = await pool.query<{
      id: string;
      team_id: string;
      email: string;
      role: string;
      status: string;
      expires_at: Date;
    }>(
      `SELECT id, team_id, email, role, status, expires_at
       FROM invitations WHERE token = $1`,
      [token],
    );

    const invite = inviteResult.rows[0];
    if (!invite) {
      throw new NotFoundError("Invitation", token);
    }

    if (invite.email.toLowerCase() !== ctx.email.toLowerCase()) {
      throw new ForbiddenError("This invite was sent to a different email address");
    }

    if (invite.status !== "pending") {
      throw new ValidationError("This invitation has already been used or revoked");
    }

    if (new Date(invite.expires_at) < new Date()) {
      throw new ValidationError("This invitation has expired");
    }

    // Create membership
    await pool.query(
      `INSERT INTO memberships (user_id, team_id, role)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id, team_id) DO NOTHING`,
      [ctx.userId, invite.team_id, invite.role],
    );

    await adoptJoinedTeam(pool, ctx.userId, invite.team_id);

    // Mark invite as accepted
    await pool.query(`UPDATE invitations SET status = 'accepted', accepted_at = now() WHERE id = $1`, [invite.id]);
    startIncludedSeatSync(syncIncludedSeats, invite.team_id);
    // A support session carries the admin's browser cookie, not the person's visit.
    if (!ctx.impersonatedByUserId) {
      void linkMarketingVisitorFromRequest(pool, req, ctx.userId, "invite_accept", linkVisitor);
    }

    // Get team name
    const teamResult = await pool.query<{ name: string }>(`SELECT name FROM teams WHERE id = $1`, [invite.team_id]);

    return jsonResponse({
      teamId: invite.team_id,
      teamName: teamResult.rows[0]?.name ?? null,
    });
  }

  return {
    handleCreateInvite,
    handleListInvites,
    handleRevokeInvite,
    handleValidateInvite,
    handleRegisterInvite,
    handleAcceptInvite,
  };
}
