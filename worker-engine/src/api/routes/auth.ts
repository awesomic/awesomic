/**
 * Auth route handlers.
 *
 * POST   /auth/register     — register new user (public)
 * POST   /auth/install      — first-run owner account behind the setup code (public; auth-install.ts)
 * POST   /auth/signin-code  — sign the owner in with the `./awesomic open` code (public; auth-first-run.ts)
 * POST   /auth/me/credentials — the setup-link owner's first email + password (auth required; auth-first-run.ts)
 * POST   /auth/login         — login (public)
 * POST   /auth/verify-email  — verify email token (public)
 * POST   /auth/password-reset/request — request a password reset token (public)
 * POST   /auth/password-reset/confirm — reset password with a token (public)
 * POST   /auth/logout        — logout (auth required)
 * GET    /auth/me            — get current user (auth required)
 * PATCH  /auth/me            — update current user (auth required)
 */

import type Redis from "ioredis";
import { recordAccountCreatedConversions, sendAccountCreatedConversions } from "@/ad-conversions/conversions.ts";
import { type AdConversionsConfig, adConversionSenders, NO_AD_CONVERSIONS } from "@/ad-conversions/senders.ts";
import { recordUserAction } from "@/admin-profiles/record-user-action.ts";
import { parseTeamMediaAllowlist } from "@/agent/model-capabilities/team-media-allowlist.ts";
import { effectiveModelAllowlist, memberAllowlistColumnSql } from "@/agent/model-capabilities/team-model-allowlist.ts";
import { parseAgentModelToggles } from "@/agent/provider-auth/model-toggles.ts";
import { buildSessionClearingCookies, buildSessionCookie } from "@/api/auth-cookies.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { requestIdOf } from "@/api/request-id.ts";
import { admissionDirectProviders } from "@/api/routes/admission-config.ts";
import { createSetCredentialsHandler, createSigninCodeHandler } from "@/api/routes/auth-first-run.ts";
import { assertInstalled, createInstallHandler } from "@/api/routes/auth-install.ts";
import { createDevLoginAsHandler } from "@/api/routes/dev-login-as.ts";
import { createDirectOAuthHandlers } from "@/api/routes/direct-oauth.ts";
import { createEmailConfirmHandler } from "@/api/routes/email-confirm.ts";
import { createMarketplaceOAuthHandlers, notifyMarketplaceSignInForUser } from "@/api/routes/marketplace-oauth.ts";
import { createNativeLoginExchangeHandler } from "@/api/routes/native-login-exchange.ts";
import { buildUserPayload, parseJobTitleInput, USER_PAYLOAD_SQL_COLUMNS } from "@/api/routes/user-payload.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import {
  ACCESS_CLAIM_LINK_TTL_HOURS,
  AccessVerificationRequiredError,
  assertNoPendingAccessClaim,
} from "@/auth/access-claim.ts";
import { appEmailLogoUrl, buildAppOrigin } from "@/auth/auth-email.ts";
import {
  extractDomain,
  generateToken,
  hashPassword,
  isValidEmail,
  PASSWORD_TIMING_EQUALIZER_HASH,
  parseSignupPhone,
  verifyPassword,
} from "@/auth/helpers.ts";
import { type InternalAdmissionMode, requirePublicAdmission } from "@/auth/internal-admission.ts";
import { acceptSignupInvitation, adoptJoinedTeam, isAcceptableSignupInvitation } from "@/auth/joined-team.ts";
import { isLocalDevAuthShortcutsEnabled } from "@/auth/local-dev-auth-shortcuts.ts";
import { linkMarketingVisitorFromRequest } from "@/auth/marketing-visitor-link.ts";
import { normalizeReturnTo, resolveOAuthAppOrigin } from "@/auth/oauth/oauth-core.ts";
import { issuePasswordResetLink, StudioPasswordLinkSentError } from "@/auth/password-reset-link.ts";
import { ensureUserHasTeam } from "@/auth/personal-team.ts";
import { deviceLabelFromUserAgent } from "@/auth/qr-device-label.ts";
import { resendVerificationEmail } from "@/auth/resend-verification-email.ts";
import type { InstallState } from "@/auth/setup-code.ts";
import { recordSignIn, type SignInMethod } from "@/auth/sign-in-record.ts";
import { startIncludedSeatSync } from "@/billing/included-seat-sync.ts";
import { isPlanPerMember } from "@/billing/plan-per-member.ts";
import type { PgPool } from "@/db/pool.ts";
import { buildFramedEmail, type EmailBody } from "@/email/email-layout.ts";
import { createEmailSenderFromEnv, type EmailSender } from "@/email/email-sender.ts";
import { CAN_SEND_TALENT_TASKS_SQL, canSendTalentTasks } from "@/marketplace/brief-seat.ts";
import { loadMarketplaceConfig } from "@/marketplace/config.ts";
import { EFFECTIVE_TEAM_FEATURE_FLAGS_SQL } from "@/marketplace/human-match-flag.ts";
import { marketingVisitorLinker } from "@/marketplace/marketing-visitor-sync.ts";
import { isMarketplaceLinkedAccount } from "@/marketplace/migrated-account.ts";
import { marketplaceSignOutFor } from "@/marketplace/sign-out.ts";
import type { OpenAiAdsConfig } from "@/openai-ads/config.ts";
import { openAiAdsLeadSender, recordOpenAiAdsLeadFromRequest } from "@/openai-ads/lead-created.ts";
import { ForbiddenError, UnauthorizedError, ValidationError, WorkerError } from "@/shared/index.ts";
import { logEvent } from "@/shared/log-events.ts";
import { createLogger } from "@/shared/logger.ts";
import { isValidUUID } from "@/shared/validation.ts";
import { readVideoStudioEnabled } from "@/video-studio/availability.ts";
import { evaluateLoginLockout, loginFailKey, recordLoginFailure } from "../lib/login-lockout.ts";

const PASSWORD_RESET_MESSAGE = "If that account exists, password reset instructions are available.";
const log = createLogger("auth");

export { buildSessionCookie };

/**
 * The sign-up and sign-in body field naming the invitation the person came from.
 * Mirrored by `INVITE_TOKEN_FIELD` in `ui/src/api/auth.ts`.
 */
export const INVITE_TOKEN_FIELD = "invite_token";

/**
 * The verify link's parameter (and the verify request's body field) naming the invitation
 * the person signed up from. Mirrored by `VERIFY_INVITE_PARAM` in `ui/src/api/auth.ts`.
 */
export const VERIFY_INVITE_PARAM = "invite";

/** The verify link carries the invitation the person signed up from, so verifying can accept it. */
function buildVerificationUrl(req: Request, token: string, invitationToken: string | null): string {
  const invite = invitationToken ? `&${VERIFY_INVITE_PARAM}=${encodeURIComponent(invitationToken)}` : "";
  return `${buildAppOrigin(req)}/verify-email?token=${encodeURIComponent(token)}${invite}`;
}

/** An invitation token a sign-up or verification names, or null when it names none or a malformed one. */
function parseInvitationToken(value: unknown): string | null {
  return typeof value === "string" && isValidUUID(value) ? value : null;
}

function requireRegistrationEmailDelivery(emailVerificationRequired: boolean): boolean {
  return process.env.NODE_ENV === "production" && emailVerificationRequired;
}

export function buildVerificationEmail(name: string, verificationUrl: string): EmailBody {
  return {
    ...buildFramedEmail({
      subject: "Confirm your Awesomic email",
      logoUrl: appEmailLogoUrl(),
      intro: [`Hi ${name},`, "Welcome to Awesomic. Please confirm your email so you can start creating:"],
      button: { label: "Confirm email", url: verificationUrl },
      outro: ["This link expires in 24 hours. If you did not create this account, you can ignore this email."],
    }),
    sender: "account",
  };
}

export interface AuthHandlerDeps {
  internalAdmissionMode?: InternalAdmissionMode;
  /** Links a Marketplace talent to this user by verified email; never throws (talent-identity-sync.ts). */
  recheckTalentLink?: (userId: string) => Promise<void>;
  /** Re-picks a team's included-seat holders once a new person joined it. */
  syncIncludedSeats?: ((teamId: string) => Promise<unknown>) | undefined;
  /** Armed by the worker boot only while the users table is empty (`auth/setup-code.ts`). */
  installState?: InstallState;
  /** Where a new account's ChatGPT ad click is reported; none without the Conversions API bundle. */
  openAiAdsConfig?: OpenAiAdsConfig | null;
  /** Where a new account is reported as an ad conversion (LinkedIn); no platform when absent. */
  adConversionsConfig?: AdConversionsConfig;
  /** The least time `POST /auth/register` takes to answer, and the clock that waits it out; tests inject both. */
  registerResponseFloor?: RegisterResponseFloor;
  /** Transactional sender factory; injectable so direct-login mail is proven without provider credentials. */
  emailSender?: () => EmailSender | null;
}

/** The floor `POST /auth/register` waits out on every answer, and the clock it is measured with. */
export interface RegisterResponseFloor {
  ms: number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

/**
 * Above a new account's hash, insert and verification email, so the answer's timing does not tell a registered
 * address from a new one. `bun test` (NODE_ENV=test) signs up many times and defaults to no floor.
 */
const REGISTER_RESPONSE_FLOOR_MS = 1_000;

function defaultRegisterResponseFloor(): RegisterResponseFloor {
  return {
    ms: process.env.NODE_ENV === "test" ? 0 : REGISTER_RESPONSE_FLOOR_MS,
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

export function createAuthHandlers(pool: PgPool, redis?: Redis, deps: AuthHandlerDeps = {}) {
  const internalAdmissionMode = deps.internalAdmissionMode ?? "public";
  // The broker's credentials for the sign-in notice. The bundle is a deployment
  // setting, so it is read once here instead of on every sign-in.
  const marketplaceConfig = loadMarketplaceConfig();
  // Sends the marketing visitor links each account moment records; null without the Marketplace.
  const linkVisitor = marketingVisitorLinker(marketplaceConfig);
  // Reports a new account's ChatGPT ad click; null without the Conversions API.
  const sendOpenAiAdsLead = openAiAdsLeadSender(deps.openAiAdsConfig ?? null);
  // Reports every new account to the configured ad platforms; none configured sends nothing.
  const adConversions = adConversionSenders(deps.adConversionsConfig ?? NO_AD_CONVERSIONS);
  const registerFloor = deps.registerResponseFloor ?? defaultRegisterResponseFloor();

  /**
   * POST /auth/register — once the body is read, every answer, success or error, waits out the response floor.
   * It starts after the body so a body held back past the floor cannot use it up before the account-dependent
   * work. A timer can fire a millisecond early, so it sleeps again until the clock really reaches the floor.
   */
  async function handleRegister(req: Request): Promise<Response> {
    await assertInstalled(deps.installState);
    requirePublicAdmission(internalAdmissionMode);
    const obj = await readJsonBody(req);
    const answerAt = registerFloor.now() + registerFloor.ms;
    try {
      return await registerAccount(req, obj);
    } finally {
      for (let left = answerAt - registerFloor.now(); left > 0; left = answerAt - registerFloor.now()) {
        await registerFloor.sleep(left);
      }
    }
  }

  async function registerAccount(req: Request, obj: Record<string, unknown>): Promise<Response> {
    const email = (typeof obj.email === "string" ? obj.email : "").trim().toLowerCase();
    const password = typeof obj.password === "string" ? obj.password : "";
    const name = typeof obj.name === "string" ? (obj.name as string).trim() : "";
    // Optional capture-only phone number. Parsed once here, at the register
    // boundary, under the same lenient contract the client enforces
    // (ui/src/lib/validation/auth.ts): absent/empty → null (no SMS
    // verification); a provided-but-invalid value is rejected below.
    const parsedPhone = parseSignupPhone(obj.phone);

    if (!isValidEmail(email)) {
      throw new ValidationError("Invalid email format", { email: "must be a valid email" });
    }
    if (password.length < 8) {
      throw new ValidationError("Password must be at least 8 characters", { password: "minimum 8 characters" });
    }
    if (!name) {
      throw new ValidationError("Name is required", { name: "must be a non-empty string" });
    }
    if (!parsedPhone.ok) {
      throw new ValidationError("Invalid phone number", {
        phone: "must be 32 characters or fewer and use only digits, spaces, and + - ( )",
      });
    }
    const phone = parsedPhone.phone;
    const invitationToken = parseInvitationToken(obj[INVITE_TOKEN_FIELD]);

    const skipEmailVerification = process.env.SKIP_EMAIL_VERIFICATION === "true";
    // Hashed before the lookup, so a registered address pays the same hash a new one does.
    const passwordHash = await hashPassword(password);

    // Check duplicate — return same response to prevent email enumeration
    const existing = await pool.query(`SELECT id FROM users WHERE email = $1`, [email]);
    if (existing.rows.length > 0) {
      // Identical response shape to a successful registration to prevent
      // attackers from discovering which emails are registered.
      // Use a random UUID so the response is indistinguishable from a real signup.
      return jsonResponse(
        {
          user: { id: crypto.randomUUID(), email, name },
          message: skipEmailVerification ? "Account created" : "Check your email to verify",
        },
        201,
      );
    }

    const registrationEmailRequired = requireRegistrationEmailDelivery(process.env.SKIP_EMAIL_VERIFICATION !== "true");
    const registrationEmailSender = createEmailSenderFromEnv();

    if (registrationEmailRequired && !registrationEmailSender) {
      throw new WorkerError("Signup email delivery is not configured", "EMAIL_NOT_CONFIGURED", 503);
    }

    // A sign-up that waits for email verification accepts its invitation only then, but links its
    // marketing visitor now, so it reads whether that invitation would be accepted.
    const pendingInviteSignUp =
      !skipEmailVerification &&
      invitationToken !== null &&
      (await isAcceptableSignupInvitation(pool, email, invitationToken));

    const verificationToken = skipEmailVerification ? null : generateToken(); // can't reach root cause because: existing auth env flag controls local-dev verification bypass.

    // The account and its ad conversions commit together (`ad-conversions/conversions.ts`).
    const createClient = await pool.connect();
    let user: { id: string; email: string; name: string };
    try {
      await createClient.query("BEGIN");
      const result = await createClient.query<{ id: string; email: string; name: string }>(
        `INSERT INTO users (email, password_hash, name, phone, verification_token, email_verified, verification_token_created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id, email, name`,
        [
          email,
          passwordHash,
          name,
          phone,
          verificationToken,
          skipEmailVerification,
          verificationToken ? new Date() : null,
        ],
      );
      user = result.rows[0]!;
      await recordAccountCreatedConversions(createClient, req, user.id, adConversions);
      await createClient.query("COMMIT");
    } catch (error) {
      await createClient.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      createClient.release();
    }

    // With verification skipped, a signup invitation (a personal link bound to this email) is
    // still honoured. An unverified address proves nothing about its domain, so it never
    // auto-joins an allowlisted team here; domain auto-join happens on verification
    // (handleVerifyEmail).
    let invitedTeamId: string | null = null;
    if (skipEmailVerification) {
      invitedTeamId = invitationToken ? await acceptSignupInvitation(pool, user, invitationToken) : null;
      if (invitedTeamId) startIncludedSeatSync(deps.syncIncludedSeats, invitedTeamId);
      await ensureUserHasTeam(pool, { userId: user.id, name: user.name, email: user.email });
    }

    try {
      await sendRegistrationEmail({
        req,
        userId: user.id,
        email: user.email,
        name: user.name,
        verificationToken,
        invitationToken,
        skipEmailVerification, // can't reach root cause because: existing auth env flag controls local-dev verification.
        emailSender: registrationEmailSender,
        requireDelivery: registrationEmailRequired,
      });
    } catch (err) {
      await pool.query(`DELETE FROM users WHERE id = $1`, [user.id]).catch((deleteErr) =>
        log.error("Failed to roll back user after registration email failure", {
          user_id: user.id,
          error: String(deleteErr),
        }),
      );
      throw err;
    }

    log.info("user registered", logEvent("user.registered", { user_id: user.id, team_id: null }));
    // When verification is skipped the account is immediately usable, so we
    // also issue a session — the UI can drop the user straight into the app
    // without forcing a second password entry. With verification required the
    // user must click the email link first; we keep the no-token response so
    // the existing "check your email" screen still triggers.
    if (skipEmailVerification) {
      // The session issuer links the marketing visitor for this path: an accepted invitation
      // makes it an invite sign-up.
      return await issueSessionResponse(
        req,
        user.id,
        "register",
        201,
        {},
        undefined,
        true,
        invitedTeamId ? "invite_register" : "register",
      );
    }
    // No session yet: link the visitor now, before the email is verified, so the link
    // survives verifying in another browser that has no visitor cookie.
    void linkMarketingVisitorFromRequest(
      pool,
      req,
      user.id,
      pendingInviteSignUp ? "invite_register" : "register",
      linkVisitor,
    );
    // The account exists now: a ChatGPT ad lead counts at creation, not at verification.
    void recordOpenAiAdsLeadFromRequest(pool, req, user.id, sendOpenAiAdsLead);
    void sendAccountCreatedConversions(pool, user.id, adConversions);

    return jsonResponse(
      {
        user: { id: user.id, email: user.email, name: user.name },
        message: "Check your email to verify",
      },
      201,
    );
  }

  async function issueSessionResponse(
    req: Request,
    userId: string,
    method: SignInMethod,
    status = 200,
    extra: Record<string, unknown> = {},
    // When set, issue the session cookie but 302-redirect to this URL instead of
    // returning JSON (the `status` arg is then ignored — the redirect is 302).
    // Used by the OAuth callback, which is reached by a browser top-level
    // navigation and must land the user in the app, not on a JSON body.
    redirectTo?: string,
    // The OAuth ladder tells the Marketplace about the sign-in itself (oauth-core
    // `signIn`), so the session it issues here must not send a second notice.
    notifyMarketplace = true,
    // This session ends a sign-up (password, invite, or an account the social ladder created in
    // the same callback): its marketing visitor link records that sign-up, not "sign_in".
    signUpLinkMethod: "register" | "invite_register" | null = null,
  ): Promise<Response> {
    // Read before the transaction's connection is taken: a failed read answers off and must never
    // abort the sign-in transaction.
    const videoStudioEnabled = await readVideoStudioEnabled(pool);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const userResult = await client.query<{
        id: string;
        email: string;
        name: string;
        role: string;
        avatar_url: string | null;
        profile_public: boolean;
        agent_model_toggles: unknown;
      }>(
        `SELECT ${USER_PAYLOAD_SQL_COLUMNS}
           FROM users
          WHERE id = $1 AND disabled = FALSE
          FOR UPDATE`,
        [userId],
      );
      const u = userResult.rows[0];
      if (!u) {
        throw new UnauthorizedError("Invalid credentials");
      }
      // Every sign-in path issues its session here, so a claimed account is refused here once for
      // all of them. A path that proves the mailbox clears the claim before it calls this.
      await assertNoPendingAccessClaim(client as unknown as PgPool, u.id);

      // Hold the active-user lock through every membership/session write so an
      // admitted account deletion either removes this session afterwards or
      // makes issuance fail before a token can escape in a response.
      await ensureUserHasTeam(client as unknown as PgPool, {
        userId: u.id,
        name: u.name,
        email: u.email,
      });

      const sessionToken = generateToken();
      await client.query(`INSERT INTO sessions (user_id, token, device_label) VALUES ($1, $2, $3)`, [
        userId,
        sessionToken,
        deviceLabelFromUserAgent(req.headers.get("user-agent")),
      ]);
      await client.query(
        `DELETE FROM sessions WHERE user_id = $1 AND token NOT IN (
          SELECT token FROM sessions WHERE user_id = $1 ORDER BY expires_at DESC LIMIT 10
        )`,
        [userId],
      );
      await recordSignIn(client, { userId, method });

      const membershipResult = await client.query<{ team_id: string; team_name: string; team_role: string }>(
        `SELECT tm.team_id, t.name AS team_name, tm.role AS team_role
         FROM memberships tm JOIN teams t ON tm.team_id = t.id
         WHERE tm.user_id = $1 AND tm.team_id = (SELECT team_id FROM users WHERE id = $1)
         LIMIT 1`,
        [userId],
      );
      const membership = membershipResult.rows[0];

      let featureFlags: unknown = {};
      // Read alongside the flags rather than in a second round trip: both are
      // team policy the UI needs at sign-in, and the allowlist decides which
      // models the model picker offers.
      let allowedAgentModels: string[] | null = null;
      let allowedImageModels: string[] | null = null;
      let allowedVideoModels: string[] | null = null;
      let planPerMember: boolean | undefined;
      let canSendTalentTasks: boolean | undefined;
      let teamLogoUrl: string | null = null;
      if (membership?.team_id) {
        const teamFlags = await client.query<{
          feature_flags: unknown;
          allowed_agent_models: unknown;
          allowed_image_models: unknown;
          allowed_video_models: unknown;
          plan_per_member: boolean | null;
          member_allowed_agent_models: unknown;
          can_send_talent_tasks: boolean;
          logo_url: string | null;
        }>(
          `SELECT ${EFFECTIVE_TEAM_FEATURE_FLAGS_SQL} AS feature_flags,
                  teams.allowed_agent_models, teams.allowed_image_models, teams.allowed_video_models,
                  teams.plan_per_member, teams.logo_url,
                  ${memberAllowlistColumnSql("mm")} AS member_allowed_agent_models,
                  ${CAN_SEND_TALENT_TASKS_SQL} AS can_send_talent_tasks
             FROM teams
             LEFT JOIN memberships mm ON mm.team_id = teams.id AND mm.user_id = $2
            WHERE teams.id = $1`,
          [membership.team_id, userId],
        );
        planPerMember = isPlanPerMember(teamFlags.rows[0]);
        featureFlags = teamFlags.rows[0]?.feature_flags ?? {};
        allowedAgentModels = effectiveModelAllowlist(
          teamFlags.rows[0]?.allowed_agent_models,
          teamFlags.rows[0]?.member_allowed_agent_models,
        ) as string[] | null;
        allowedImageModels = parseTeamMediaAllowlist(teamFlags.rows[0]?.allowed_image_models) as string[] | null;
        allowedVideoModels = parseTeamMediaAllowlist(teamFlags.rows[0]?.allowed_video_models) as string[] | null;
        canSendTalentTasks = teamFlags.rows[0]?.can_send_talent_tasks === true;
        teamLogoUrl = teamFlags.rows[0]?.logo_url ?? null;
      }

      const response = redirectTo
        ? new Response(null, { status: 302, headers: { Location: redirectTo } })
        : jsonResponse(
            {
              ...extra,
              token: sessionToken,
              user: buildUserPayload(
                u,
                {
                  teamId: membership?.team_id ?? null,
                  teamName: membership?.team_name ?? null,
                  teamRole: membership?.team_role ?? null,
                  allowedAgentModels,
                  allowedImageModels,
                  allowedVideoModels,
                  planPerMember,
                  canSendTalentTasks,
                  logoUrl: teamLogoUrl,
                },
                featureFlags,
                { videoStudioEnabled },
              ),
            },
            status,
          );
      response.headers.set("Set-Cookie", buildSessionCookie(req, sessionToken));
      await client.query("COMMIT");
      log.info("signed in", logEvent("auth.login", { user_id: userId, request_id: requestIdOf(req) }));
      // Every session issued here (password, register, email link, access claim, OAuth, QR, dev login) re-checks the talent link; impersonation never reaches this issuer.
      void deps.recheckTalentLink?.(userId);
      // The Marketplace counts a customer's Studio sign-in (Accepted / Last sign-in),
      // so every session issued to a linked customer tells it — with a password, an
      // email link or any social provider. Fire-and-forget: the sign-in never waits
      // for the notice, and a failing notice never breaks it.
      if (notifyMarketplace) {
        void notifyMarketplaceSignInForUser(pool, marketplaceConfig, userId);
      }
      // Every sign-in links the browser's marketing visitor (a second device adds a row).
      // Fire-and-forget like the notices above: attribution never delays or fails a sign-in.
      void linkMarketingVisitorFromRequest(pool, req, userId, signUpLinkMethod ?? "sign_in", linkVisitor);
      // A session that ends a sign-up is the account's creation: report it as an ad conversion.
      if (signUpLinkMethod) {
        void recordOpenAiAdsLeadFromRequest(pool, req, userId, sendOpenAiAdsLead);
        // Recorded with the account: its sign-up (`handleRegister`) or the social sign-in that created it.
        void sendAccountCreatedConversions(pool, userId, adConversions);
      }
      return response;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function sendRegistrationEmail(args: {
    req: Request;
    userId: string;
    email: string;
    name: string;
    verificationToken: string | null;
    invitationToken: string | null;
    skipEmailVerification: boolean; // can't reach root cause because: existing auth env flag controls local-dev verification bypass.
    emailSender: EmailSender | null;
    requireDelivery: boolean;
  }): Promise<void> {
    // Without a verification step there is nothing to send here: the welcome is the
    // never-prompted lifecycle email N1 (AWE-234), sent by the lifecycle sweep.
    if (!args.verificationToken) return;
    if (!args.emailSender) {
      if (args.requireDelivery) {
        throw new WorkerError("Signup email delivery is not configured", "EMAIL_NOT_CONFIGURED", 503);
      }
      log.warn("Mailtrap not configured — skipping registration email", { user_id: args.userId });
      return;
    }

    const message = buildVerificationEmail(
      args.name,
      buildVerificationUrl(args.req, args.verificationToken, args.invitationToken),
    );

    try {
      await args.emailSender.send({ to: args.email, ...message });
      await pool.query(`UPDATE users SET welcome_email_sent_at = NOW() WHERE id = $1`, [args.userId]);
      log.info("Registration email sent", { user_id: args.userId, kind: "verify" });
    } catch (err) {
      log.error("Failed to send registration email", { user_id: args.userId, error: String(err) });
      if (args.requireDelivery) {
        throw new WorkerError("Unable to send signup email", "EMAIL_DELIVERY_FAILED", 502);
      }
    }
  }

  /**
   * POST /auth/login
   */
  async function handleLogin(req: Request): Promise<Response> {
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
    const password = typeof obj.password === "string" ? obj.password : "";
    // Signing in from an invite while still unverified: the re-sent verify link keeps the invite.
    const invitationToken = parseInvitationToken(obj[INVITE_TOKEN_FIELD]);

    if (!email || !password) {
      throw new UnauthorizedError("Invalid credentials");
    }

    // Per-email brute-force protection. The lockout module repairs a counter
    // that lost its window instead of turning it into a permanent 429.
    if (redis) {
      const lockout = await evaluateLoginLockout(redis, email);
      if (lockout.locked) {
        throw new WorkerError(
          `Too many failed login attempts. Try again in ${Math.ceil(lockout.retryAfterSec / 60)} minutes.`,
          "RATE_LIMITED",
          429,
        );
      }
    }

    // Look up user
    const userResult = await pool.query<{
      id: string;
      email: string;
      name: string;
      password_hash: string | null;
      email_verified: boolean;
      role: string;
      avatar_url: string | null;
      access_claim_pending: boolean;
    }>(
      `SELECT id, email, name, password_hash, email_verified, role, avatar_url,
              security_claim_pending_at IS NOT NULL AS access_claim_pending
       FROM users WHERE email = $1 AND disabled = FALSE`,
      [email],
    );

    const user = userResult.rows[0];
    if (!user) {
      // Run dummy bcrypt verify to equalize timing with real lookups
      await verifyPassword("dummy", PASSWORD_TIMING_EQUALIZER_HASH);
      if (redis) {
        await recordLoginFailure(redis, email);
      }
      log.info("sign-in refused", logEvent("auth.login_failed", { request_id: requestIdOf(req) }));
      throw new UnauthorizedError("Invalid credentials");
    }

    // A claimed account has no password and no sessions until its owner proves the mailbox, so a
    // sign-in attempt is sent to "Verify your access" instead of a failed login. Answered before
    // any password check: the claim cleared the password, so none can match.
    if (user.access_claim_pending) {
      throw new AccessVerificationRequiredError();
    }

    // Fail closed for OAuth-only accounts. Since migration 273 made
    // password_hash nullable, a user created via a social provider (PR2) has a
    // NULL/empty hash and must NEVER authenticate through the password path.
    // Do not feed a null/empty hash to verifyPassword (Bun.password.verify
    // throws on an empty hash), and return the same generic error as a wrong
    // password so the response can't be used to probe whether an account is
    // OAuth-only. The dummy verify keeps timing equal to the real-hash path.
    if (!user.password_hash) {
      await verifyPassword("dummy", PASSWORD_TIMING_EQUALIZER_HASH);
      if (redis) {
        await recordLoginFailure(redis, email);
      }
      log.info("sign-in refused", logEvent("auth.login_failed", { request_id: requestIdOf(req) }));
      // A client migrated from the Marketplace has no Studio password yet, so this sign-in can never succeed:
      // email them the set-password link and say so, instead of a dead end. Reveals that the account exists,
      // which the product owner accepted (#4671), like "Verify your access" for a claimed account.
      if (user.email_verified && (await isMarketplaceLinkedAccount(pool, user.id))) {
        // "We sent a link" must be true: with no email service it can only be said where the page shows the link.
        const emailSender = createEmailSenderFromEnv();
        if (!emailSender && (process.env.NODE_ENV === "production" || !isLocalDevAuthShortcutsEnabled())) {
          throw new WorkerError("Password reset email delivery is not configured", "EMAIL_NOT_CONFIGURED", 503);
        }
        throw new StudioPasswordLinkSentError(await issuePasswordResetLink(pool, req, user, emailSender));
      }
      throw new UnauthorizedError("Invalid credentials");
    }

    const valid = await verifyPassword(password, user.password_hash);
    if (!valid) {
      if (redis) {
        await recordLoginFailure(redis, email);
      }
      log.info("sign-in refused", logEvent("auth.login_failed", { user_id: user.id, request_id: requestIdOf(req) }));
      throw new UnauthorizedError("Invalid credentials");
    }

    if (!user.email_verified && process.env.SKIP_EMAIL_VERIFICATION !== "true") {
      const sender = createEmailSenderFromEnv();
      let message =
        "Email not verified. We couldn't send a confirmation link. Try signing in again in one minute, or contact support.";
      if (sender) {
        try {
          const sent = await resendVerificationEmail(pool, user.id, (token) =>
            sender.send({
              to: user.email,
              ...buildVerificationEmail(user.name, buildVerificationUrl(req, token, invitationToken)),
            }),
          );
          message = sent
            ? "Email not verified. We sent a new confirmation link. Check your inbox and spam folder, and use the newest email."
            : "Email not verified. Check your inbox and spam folder. Wait one minute before signing in again to request a new link.";
        } catch {
          log.warn("Verification email resend failed", { user_id: user.id });
        }
      }
      throw new ForbiddenError(message);
    }

    // Clear brute-force counter on successful login
    if (redis) {
      await redis.del(loginFailKey(email));
    }

    // Issue the session via the shared path. issueSessionResponse owns the
    // canonical session+user response shape AND calls ensureUserHasTeam — so a
    // user whose email domain isn't in any team's allowlist still gets a
    // personal workspace instead of hitting "project not found: not_found" on
    // every project-scoped route (which a plain re-login would never heal).
    return await issueSessionResponse(req, user.id, "password", 200);
  }

  /**
   * POST /auth/verify-email
   */
  async function handleVerifyEmail(req: Request): Promise<Response> {
    const url = new URL(req.url);
    let token = url.searchParams.get("token");
    let invitationToken = parseInvitationToken(url.searchParams.get(VERIFY_INVITE_PARAM));

    // Also accept token from JSON body (for frontend compatibility)
    if (!token) {
      try {
        const body = (await req.json()) as Record<string, unknown>;
        if (typeof body.token === "string") {
          token = body.token;
        }
        invitationToken ??= parseInvitationToken(body[VERIFY_INVITE_PARAM]);
      } catch {
        // no body — token remains null
      }
    }

    if (!token) {
      throw new ValidationError("Verification token is required", { token: "missing" });
    }

    const result = await pool.query<{ id: string; email: string }>(
      `UPDATE users SET email_verified = true, verification_token = NULL, verification_token_created_at = NULL
       WHERE verification_token = $1 AND email_verified = false AND disabled = FALSE
         AND verification_token_created_at > now() - interval '24 hours'
       RETURNING id, email`,
      [token],
    );

    if ((result.rowCount ?? 0) === 0) {
      throw new ValidationError("Invalid or expired verification token");
    }

    // The address is proven now: join the team whose invitation they signed up from first
    const verifiedUser = result.rows[0]!;
    const invitedTeamId = invitationToken ? await acceptSignupInvitation(pool, verifiedUser, invitationToken) : null;
    if (invitedTeamId) startIncludedSeatSync(deps.syncIncludedSeats, invitedTeamId);
    // Auto-join teams based on domain allowlist (only after email is verified)
    const domain = extractDomain(verifiedUser.email);
    if (domain) {
      const teams = await pool.query<{ id: string }>(`SELECT id FROM teams WHERE $1 = ANY(domain_allowlist)`, [domain]);
      for (const team of teams.rows) {
        await pool.query(
          `INSERT INTO memberships (user_id, team_id, role)
           VALUES ($1, $2, 'member')
           ON CONFLICT (user_id, team_id) DO NOTHING`,
          [verifiedUser.id, team.id],
        );
        // Set first matching team as default
        await adoptJoinedTeam(pool, verifiedUser.id, team.id);
        startIncludedSeatSync(deps.syncIncludedSeats, team.id);
      }
    }
    // Issue a session so the UI can drop the user straight into the app —
    // clicking the verify link is sufficient proof of identity, no second
    // password prompt needed. Mirrors the auto-login that handleRegister
    // does when SKIP_EMAIL_VERIFICATION=true.
    return await issueSessionResponse(req, verifiedUser.id, "email_verify", 200, { message: "Email verified" });
  }

  /**
   * POST /auth/password-reset/request
   */
  async function handlePasswordResetRequest(req: Request): Promise<Response> {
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

    if (!isValidEmail(email)) {
      throw new ValidationError("Invalid email format", { email: "must be a valid email" });
    }

    const emailSender = createEmailSenderFromEnv();
    if (!emailSender && process.env.NODE_ENV === "production") {
      throw new WorkerError("Password reset email delivery is not configured", "EMAIL_NOT_CONFIGURED", 503);
    }

    const userResult = await pool.query<{ id: string; email: string }>(
      `SELECT id, email
       FROM users
       WHERE LOWER(email) = $1 AND email_verified = true AND disabled = FALSE
       ORDER BY (email = $1) DESC, created_at ASC
       LIMIT 1`,
      [email],
    );

    const response: { message: string; resetUrl?: string } = { message: PASSWORD_RESET_MESSAGE };
    const user = userResult.rows[0];
    if (!user) {
      return jsonResponse(response);
    }

    // One reset email per account per interval (`issuePasswordResetLink`): a request inside the interval answers
    // the same way and keeps the earlier link.
    const resetUrl = await issuePasswordResetLink(pool, req, user, emailSender);
    if (resetUrl) response.resetUrl = resetUrl;

    return jsonResponse(response);
  }

  /**
   * POST /auth/password-reset/confirm
   */
  async function handlePasswordResetConfirm(req: Request): Promise<Response> {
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
    const token = typeof obj.token === "string" ? obj.token.trim() : "";
    const password = typeof obj.password === "string" ? obj.password : "";

    if (!token) {
      throw new ValidationError("Reset token is required", { token: "missing" });
    }
    if (password.length < 8) {
      throw new ValidationError("Password must be at least 8 characters", { password: "minimum 8 characters" });
    }

    const passwordHash = await hashPassword(password);
    // A link sent for a security claim lives `ACCESS_CLAIM_LINK_TTL_HOURS`; an ordinary reset link
    // one hour. Setting the password from either proves the mailbox, so it also ends the claim.
    const result = await pool.query<{ id: string; claimed: boolean }>(
      `WITH target AS (
         SELECT id, security_claim_pending_at IS NOT NULL AS claimed
           FROM users
          WHERE verification_token = $1
            AND email_verified = true
            AND disabled = FALSE
            AND verification_token_created_at > NOW() - CASE
                  WHEN security_claim_pending_at IS NOT NULL THEN make_interval(hours => $3)
                  ELSE INTERVAL '1 hour'
                END
          FOR UPDATE
       )
       UPDATE users u
          SET password_hash = $2, verification_token = NULL, verification_token_created_at = NULL,
              security_claim_pending_at = NULL
         FROM target
        WHERE u.id = target.id
       RETURNING u.id, target.claimed`,
      [token, passwordHash, ACCESS_CLAIM_LINK_TTL_HOURS],
    );

    const user = result.rows[0];
    if (!user) {
      throw new ValidationError("Invalid or expired reset token");
    }

    await pool.query(`DELETE FROM sessions WHERE user_id = $1`, [user.id]);
    // App push tokens saved with a session went with it (cascade); older ones carry no
    // session, so a password reset drops them too and each device re-registers on launch.
    await pool.query(`DELETE FROM native_push_tokens WHERE user_id = $1 AND session_id IS NULL`, [user.id]);
    if (redis) {
      const emailResult = await pool.query<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [user.id]);
      const email = emailResult.rows[0]?.email;
      if (email) await redis.del(loginFailKey(email));
    }

    // Finishing a claim signs the owner straight in: they never asked to be signed out, and the link
    // they used is the proof. An ordinary reset keeps sending the user back to sign in.
    if (user.claimed) {
      return await issueSessionResponse(req, user.id, "access_claim", 200, { message: "Access verified" });
    }
    return jsonResponse({ message: "Password reset successfully" });
  }

  /**
   * POST /auth/logout (auth required — token extracted from header)
   */
  async function handleLogout(req: Request, ctx: AuthContext): Promise<Response> {
    if (ctx.sessionToken) {
      await pool.query(`DELETE FROM sessions WHERE token = $1`, [ctx.sessionToken]);
    }

    log.info("signed out", logEvent("auth.logout", { user_id: ctx.userId, request_id: requestIdOf(req) }));
    // The web app's sign-out for a migrated customer (`marketplace/sign-out.ts`), so its session cannot sign them straight back in.
    // The worker, not the browser UI, owns the external return target.
    const requestedReturnTo = new URL(req.url).searchParams.get("return_to");
    const returnTo = normalizeReturnTo(requestedReturnTo);
    const trustedReturnTo = requestedReturnTo?.trim() === returnTo ? returnTo : null;
    const appOrigin = resolveOAuthAppOrigin();
    const studioLoginUrl = appOrigin
      ? `${appOrigin}/login${trustedReturnTo ? `?${new URLSearchParams({ return_to: trustedReturnTo })}` : ""}`
      : null;
    const marketplaceSignOut = await marketplaceSignOutFor(pool, marketplaceConfig, ctx, studioLoginUrl);

    const response = jsonResponse({
      message: "Logged out",
      ...(marketplaceSignOut ? { marketplace_sign_out_url: marketplaceSignOut } : {}),
    });
    for (const cookie of buildSessionClearingCookies(req)) {
      response.headers.append("Set-Cookie", cookie);
    }
    return response;
  }

  /**
   * GET /auth/me (auth required)
   */
  async function handleGetMe(_req: Request, ctx: AuthContext): Promise<Response> {
    // Fetch full user data including avatar
    const userResult = await pool.query<{
      id: string;
      email: string;
      name: string;
      role: string;
      avatar_url: string | null;
      profile_public: boolean;
      agent_model_toggles: unknown;
    }>(
      `SELECT ${USER_PAYLOAD_SQL_COLUMNS}
         FROM users WHERE id = $1`,
      [ctx.userId],
    );

    const user = userResult.rows[0];
    if (!user) {
      throw new UnauthorizedError("User not found");
    }

    // Team feature flags — surfaced to the UI so client-side guards can
    // skip route-mounting / data prefetch for teams without the flag
    // instead of issuing guaranteed 404 requests. Codex /review round-15
    // (2026-04-22). `feature_flags` is JSONB — we send it through as
    // whatever pg returns (object or string, see AGENTS.md § Conditional gotchas).
    let featureFlags: unknown = {};
    // Same read as the sign-in path above, for the same reason: this response
    // rehydrates the client, so the model picker's copy of the team allowlist
    // has to refresh with it.
    let allowedAgentModels: string[] | null = null;
    let allowedImageModels: string[] | null = null;
    let allowedVideoModels: string[] | null = null;
    let planPerMember: boolean | undefined;
    let canSendTalentTasks: boolean | undefined;
    let teamLogoUrl: string | null = null;
    if (ctx.teamId) {
      const teamFlags = await pool.query<{
        feature_flags: unknown;
        allowed_agent_models: unknown;
        allowed_image_models: unknown;
        allowed_video_models: unknown;
        plan_per_member: boolean | null;
        member_allowed_agent_models: unknown;
        can_send_talent_tasks: boolean;
        logo_url: string | null;
      }>(
        `SELECT ${EFFECTIVE_TEAM_FEATURE_FLAGS_SQL} AS feature_flags,
                teams.allowed_agent_models, teams.allowed_image_models, teams.allowed_video_models,
                teams.plan_per_member, teams.logo_url,
                ${memberAllowlistColumnSql("mm")} AS member_allowed_agent_models,
                ${CAN_SEND_TALENT_TASKS_SQL} AS can_send_talent_tasks
           FROM teams
           LEFT JOIN memberships mm ON mm.team_id = teams.id AND mm.user_id = $2
          WHERE teams.id = $1`,
        [ctx.teamId, ctx.userId],
      );
      planPerMember = isPlanPerMember(teamFlags.rows[0]);
      featureFlags = teamFlags.rows[0]?.feature_flags ?? {};
      allowedAgentModels = effectiveModelAllowlist(
        teamFlags.rows[0]?.allowed_agent_models,
        teamFlags.rows[0]?.member_allowed_agent_models,
      ) as string[] | null;
      allowedImageModels = parseTeamMediaAllowlist(teamFlags.rows[0]?.allowed_image_models) as string[] | null;
      allowedVideoModels = parseTeamMediaAllowlist(teamFlags.rows[0]?.allowed_video_models) as string[] | null;
      canSendTalentTasks = teamFlags.rows[0]?.can_send_talent_tasks === true;
      teamLogoUrl = teamFlags.rows[0]?.logo_url ?? null;
    }

    // The session row is the only record of an impersonation every tab can read:
    // the admin token the UI keeps for "Return to admin" lives in one tab's
    // sessionStorage, so a second tab or a new window learns it from here.
    let impersonation: { by: { id: string; email: string; name: string } } | null = null;
    if (ctx.impersonatedByUserId) {
      const admin = await pool.query<{ id: string; email: string; name: string | null }>(
        `SELECT id, email, name FROM users WHERE id = $1`,
        [ctx.impersonatedByUserId],
      );
      const by = admin.rows[0];
      // `sessions.impersonated_by_user_id` cascades on delete, so a missing admin
      // means this session is being removed with them.
      if (!by) throw new UnauthorizedError("Session ended");
      impersonation = { by: { id: by.id, email: by.email, name: by.name ?? "" } };
    }

    const videoStudioEnabled = await readVideoStudioEnabled(pool);
    return jsonResponse({
      impersonation,
      user: buildUserPayload(
        user,
        {
          teamId: ctx.teamId,
          teamName: ctx.teamName,
          teamRole: ctx.teamRole,
          allowedAgentModels,
          allowedImageModels,
          allowedVideoModels,
          planPerMember,
          canSendTalentTasks,
          logoUrl: teamLogoUrl,
        },
        featureFlags,
        { videoStudioEnabled },
      ),
    });
  }

  /**
   * PATCH /auth/me (auth required)
   */
  async function handleUpdateMe(req: Request, ctx: AuthContext): Promise<Response> {
    const obj = await readJsonBody(req);

    const name =
      obj.name !== undefined ? (typeof obj.name === "string" ? (obj.name as string).trim() : null) : undefined;
    const avatarUrl =
      obj.avatarUrl !== undefined ? (typeof obj.avatarUrl === "string" ? (obj.avatarUrl as string) : null) : undefined;

    // Public-profile visibility toggle (migration 113). Strict boolean; a typo
    // must not silently flip who can see the user's profile. The key is the
    // snake_case wire name: `request()` converts `updateMeApi({ profilePublic })`.
    if (obj.profile_public !== undefined && typeof obj.profile_public !== "boolean") {
      throw new ValidationError("profile_public must be a boolean", { profile_public: "must be a boolean" });
    }
    const profilePublic = obj.profile_public as boolean | undefined;
    const agentModelToggles =
      obj.agent_model_toggles !== undefined ? parseAgentModelToggles(obj.agent_model_toggles) : undefined;
    const jobTitle = obj.job_title !== undefined ? parseJobTitleInput(obj.job_title) : undefined;

    // Validate avatarUrl if provided
    if (avatarUrl !== undefined && avatarUrl !== null) {
      try {
        const parsed = new URL(avatarUrl);
        if (parsed.protocol !== "https:") {
          throw new ValidationError("Avatar URL must use HTTPS", { avatarUrl: "must be an HTTPS URL" });
        }
      } catch (e) {
        if (e instanceof ValidationError) throw e;
        throw new ValidationError("Invalid avatar URL format", { avatarUrl: "must be a valid URL" });
      }
    }

    if (
      name === undefined &&
      avatarUrl === undefined &&
      profilePublic === undefined &&
      agentModelToggles === undefined &&
      jobTitle === undefined
    ) {
      // No fields to update — return current user unchanged
      const currentResult = await pool.query<{
        id: string;
        email: string;
        name: string;
        role: string;
        avatar_url: string | null;
        profile_public: boolean;
        agent_model_toggles: unknown;
      }>(
        `SELECT ${USER_PAYLOAD_SQL_COLUMNS}
           FROM users WHERE id = $1`,
        [ctx.userId],
      );
      const currentUser = currentResult.rows[0];
      if (!currentUser) {
        throw new UnauthorizedError("User not found");
      }
      return jsonResponse({
        user: buildUserPayload(currentUser, {
          teamId: ctx.teamId,
          teamName: ctx.teamName,
          teamRole: ctx.teamRole,
          // The client replaces its whole user on a profile save, so the seat flag travels on this
          // branch too — a request that changes nothing must not drop it.
          canSendTalentTasks: await canSendTalentTasks(pool, ctx.userId, ctx.teamId),
        }),
      });
    }

    const setClauses: string[] = [];
    const params: unknown[] = [];
    let paramIndex = 1;

    if (name !== undefined) {
      setClauses.push(`name = $${paramIndex++}`);
      params.push(name);
    }
    if (avatarUrl !== undefined) {
      setClauses.push(`avatar_url = $${paramIndex++}`);
      params.push(avatarUrl);
    }
    if (profilePublic !== undefined) {
      setClauses.push(`profile_public = $${paramIndex++}`);
      params.push(profilePublic);
    }
    if (agentModelToggles !== undefined) {
      setClauses.push(`agent_model_toggles = $${paramIndex++}`);
      params.push(agentModelToggles);
    }
    if (jobTitle !== undefined) {
      setClauses.push(`job_title = $${paramIndex++}`);
      params.push(jobTitle);
    }

    params.push(ctx.userId);

    const result = await pool.query<{
      id: string;
      email: string;
      name: string;
      role: string;
      avatar_url: string | null;
      profile_public: boolean;
      agent_model_toggles: unknown;
    }>(
      `UPDATE users SET ${setClauses.join(", ")}
       WHERE id = $${paramIndex}
       RETURNING ${USER_PAYLOAD_SQL_COLUMNS}`,
      params,
    );

    const user = result.rows[0];
    if (!user) {
      throw new UnauthorizedError("User not found");
    }
    void recordUserAction(pool, ctx, "settings_changed");

    return jsonResponse({
      user: buildUserPayload(user, {
        teamId: ctx.teamId,
        teamName: ctx.teamName,
        teamRole: ctx.teamRole,
        // The client replaces its whole user on a profile save, so the seat flag travels here too:
        // a Talent send must not stop working because someone renamed their profile.
        canSendTalentTasks: await canSendTalentTasks(pool, ctx.userId, ctx.teamId),
      }),
    });
  }

  // Marketplace social login (start + callback + status) is owned by marketplace-oauth.ts;
  // this wires it with the shared pool/redis and the canonical session issuer.
  const marketplaceOAuth = createMarketplaceOAuthHandlers({
    pool,
    redis,
    socialLoginEnabled: internalAdmissionMode !== "invite-only",
    allowNewUsers: internalAdmissionMode !== "invite-only",
    installRequired: async () => (await deps.installState?.isRequired()) === true,
    syncIncludedSeats: deps.syncIncludedSeats,
    // The OAuth ladder sends the Marketplace notice itself (oauth-core `signIn`),
    // so the session it issues here must not send a second one.
    issueSession: (req, userId, redirectTo, method, accountCreated) =>
      issueSessionResponse(req, userId, method, 302, {}, redirectTo, false, accountCreated ? "register" : null),
    recordAccountCreated: (client, req, userId) => recordAccountCreatedConversions(client, req, userId, adConversions),
  });

  // Direct Google/LinkedIn/Facebook login through Studio's own provider apps (direct-oauth.ts). Its
  // session issuer sends the Marketplace's sign-in notice for a linked customer, as a password sign-in does.
  const directOAuth = createDirectOAuthHandlers({
    pool,
    redis,
    socialLoginEnabled: internalAdmissionMode !== "invite-only",
    allowNewUsers: internalAdmissionMode !== "invite-only",
    installRequired: async () => (await deps.installState?.isRequired()) === true,
    issueSession: (req, userId, redirectTo, method, accountCreated) =>
      issueSessionResponse(req, userId, method, 302, {}, redirectTo, true, accountCreated ? "register" : null),
    recordAccountCreated: (client, req, userId) => recordAccountCreatedConversions(client, req, userId, adConversions),
    ...(deps.emailSender ? { emailSender: deps.emailSender } : {}),
  });
  const handleNativeLoginExchange = createNativeLoginExchangeHandler({
    redis,
    issueSession: (req, userId, method, accountCreated) =>
      issueSessionResponse(req, userId, method, 302, {}, "/", true, accountCreated ? "register" : null),
  });
  const handleEmailConfirm = createEmailConfirmHandler({
    pool,
    redis,
    socialLoginEnabled: internalAdmissionMode !== "invite-only",
    allowNewUsers: internalAdmissionMode !== "invite-only",
    installRequired: async () => (await deps.installState?.isRequired()) === true,
    issueSession: (req, userId, returnTo, accountCreated) =>
      issueSessionResponse(
        req,
        userId,
        "facebook",
        200,
        { redirect_to: returnTo },
        undefined,
        true,
        accountCreated ? "register" : null,
      ),
    recordAccountCreated: (client, req, userId) => recordAccountCreatedConversions(client, req, userId, adConversions),
  });

  // The password-login response for QR sign-in, a sign-in route owned elsewhere; its session is
  // recorded as `qr_login`.
  const issueSession = (req: Request, userId: string) => issueSessionResponse(req, userId, "qr_login");
  return {
    handleRegister,
    handleInstall: createInstallHandler({
      pool,
      installState: deps.installState,
      // The first owner creates the account here, so the sign-in records as a registration.
      issueSession: (req, userId) => issueSessionResponse(req, userId, "register", 201),
    }),
    handleSigninCode: createSigninCodeHandler({
      pool,
      issueSession: (req, userId) => issueSessionResponse(req, userId, "signin_code"),
    }),
    handleSetCredentials: createSetCredentialsHandler(pool),
    handleAdmission: async () =>
      jsonResponse({
        admission_mode: internalAdmissionMode,
        install_required: (await deps.installState?.isRequired()) === true,
        direct_providers: admissionDirectProviders(internalAdmissionMode, redis),
      }),
    handleLogin,
    issueSession,
    handleDevLoginAs: createDevLoginAsHandler({
      pool,
      issueSession: (req, userId, method) => issueSessionResponse(req, userId, method),
    }),
    handleVerifyEmail,
    handlePasswordResetRequest,
    handlePasswordResetConfirm,
    handleLogout,
    handleGetMe,
    handleUpdateMe,
    handleSocialStart: marketplaceOAuth.handleSocialStart,
    handleSocialCallback: marketplaceOAuth.handleSocialCallback,
    handleSocialStatus: marketplaceOAuth.handleSocialStatus,
    handleDirectOAuthStart: directOAuth.handleDirectStart,
    handleDirectOAuthCallback: directOAuth.handleDirectCallback,
    handleNativeLoginExchange,
    handleEmailConfirm,
  };
}
