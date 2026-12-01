/**
 * Provider-neutral OAuth LOGIN core: the random state, the browser-bound
 * state-cookie helpers, the `normalizeReturnTo` open-redirect guard, the
 * single-use Redis state store, and the security-critical account-resolution
 * ladder `resolveOAuthCallback`. An {@link OAuthAdapter} supplies only the
 * provider-specific bits (code→token exchange, verified-profile read, name
 * derivation); the Marketplace broker adapter is the first consumer. Login only —
 * provider tokens are never persisted.
 */

import { createHash, randomBytes } from "node:crypto";
import { accessClaimPending, clearAccessClaimByVerifiedEmail, VERIFY_ACCESS_PATH } from "@/auth/access-claim.ts";
import { ensureUserHasTeam } from "@/auth/personal-team.ts";
import type { PgPool } from "@/db/pool.ts";
import { MARKETPLACE_TRUSTED_LINK_SOURCE } from "@/marketplace/types.ts";

/**
 * Where a `findLinkedUser` provider sends a customer whose identity is connected to a Studio account
 * by an unproved link (`findUnprovedLinkedUser`): a page that says how to sign in to that account.
 * The UI mounts it (`ui/src/App.tsx`) and mirrors this literal in `ui/src/lib/connected-account.ts`.
 */
const CONNECTED_ACCOUNT_SIGN_IN_PATH = "/connected-account";

/**
 * Where a `findLinkedUser` provider sends a customer it could not open an account for: a page that
 * offers to contact us or to start a new account. The UI mirrors this literal on that page.
 */
const ACCOUNT_UNAVAILABLE_PATH = "/account-unavailable";

/** What `healUnlinkedUser` did: an account is now linked, the email belongs to an account it must not touch, or neither. */
export type OAuthHealOutcome = "linked" | "existing_account" | "unavailable";

/**
 * Why a `findLinkedUser` provider refused an account that already exists for its identity's email:
 * no link ties the account to the identity (`email_not_linked`), or only one that proves nothing
 * (`unproved_link`, for `marketplace` an admin Sync's `email_match` link).
 */
export type OAuthUnlinkedSignInReason = "email_not_linked" | "unproved_link";

/** Redis state / state-cookie lifetime: long enough for a consent round-trip, short enough to bound replay. */
export const OAUTH_STATE_TTL_SECONDS = 10 * 60;

/** Prefix that marks a direct-provider OAuth state as an app-held PKCE flow. */
export const NATIVE_OAUTH_STATE_PREFIX = "n.";

/** RFC 7636 S256 verifier shape accepted by the native exchange boundary. */
export function isPkceVerifier(value: string): boolean {
  return /^[A-Za-z0-9._~-]{43,128}$/.test(value);
}

/** Base64url SHA-256 challenge shape produced by an S256 verifier. */
export function isPkceChallenge(value: string): boolean {
  return /^[A-Za-z0-9_-]{43}$/.test(value);
}

// Module-private; `generateOAuthState` and `generatePkcePair` are its callers. figma-oauth.ts /
// mcp-oauth.ts keep their own local copies.
function base64UrlEncode(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A fresh, unguessable state value for the CSRF handshake. */
export function generateOAuthState(): string {
  return base64UrlEncode(randomBytes(24));
}

/**
 * A PKCE pair (RFC 7636): a 43-char base64url verifier kept server-side and its
 * S256 challenge sent on the authorize URL.
 */
export function generatePkcePair(): { verifier: string; challenge: string } {
  const verifier = base64UrlEncode(randomBytes(32));
  const challenge = base64UrlEncode(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

/** Redis key for a pending flow, namespaced per provider (e.g. `google:oauth:state:<state>`). */
export function oauthStateKey(provider: string, state: string): string {
  return `${provider}:oauth:state:${state}`;
}

/**
 * Browser-bound state cookie (login-CSRF guard): the callback requires it to equal
 * the `state` param, so an attacker cannot plant their own code/state and log a
 * victim into the attacker's account. SameSite=Lax to survive the top-level GET;
 * each provider passes its own name, so handshakes never share a cookie.
 *
 * Over https the cookie is `__Host-` prefixed (Secure, Path=/, no Domain). A
 * browser accepts that name only from this exact host, so a page on a sibling
 * subdomain cannot plant a state of its own; the reader then accepts only the
 * prefixed name. Plain-http local dev cannot hold a `__Host-` cookie and keeps
 * the bare name.
 */
export function oauthStateCookieName(name: string, secure: boolean): string {
  return secure ? `__Host-${name}` : name;
}

export function buildOAuthStateCookie(params: {
  name: string;
  state: string;
  secure: boolean;
  ttlSeconds: number;
}): string {
  const { name, state, secure, ttlSeconds } = params;
  return `${oauthStateCookieName(name, secure)}=${state}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${ttlSeconds}${secure ? "; Secure" : ""}`;
}

export function readOAuthStateCookie(name: string, cookieHeader: string | null, secure: boolean): string | null {
  const wanted = oauthStateCookieName(name, secure);
  for (const part of (cookieHeader ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === wanted && value.length > 0) return value.join("=");
  }
  return null;
}

export interface OAuthStateRecord {
  verifier: string;
  returnTo: string;
  /** Native-app PKCE challenge. Absent for ordinary browser and Marketplace flows. */
  codeChallenge?: string;
}

/** Minimal Redis surface (satisfied by ioredis). `getdel` is atomic so a state is consumed exactly once. */
export interface OAuthStateStore {
  set(key: string, value: string, mode: "EX", ttlSeconds: number): Promise<unknown>;
  getdel(key: string): Promise<string | null>;
}

/**
 * Trusted Studio origin for OAuth redirects and provider callback URLs. Only
 * `PUBLIC_APP_URL` is trusted — never the request Host (that would be an open
 * redirect). Production requires `https:` (a plaintext-HTTP redirect target for
 * the single-use code is a downgrade risk); non-production also tolerates `http:`,
 * matching `loadMarketplaceConfig`'s URL rule. A missing/malformed/insecure value
 * returns null → inert 404, instead of throwing later when a URL is built.
 */
export function resolveOAuthAppOrigin(production = process.env.NODE_ENV === "production"): string | null {
  const configured = process.env.PUBLIC_APP_URL?.trim();
  if (!configured) return null;
  try {
    const url = new URL(configured);
    const schemeOk = production ? url.protocol === "https:" : url.protocol === "https:" || url.protocol === "http:";
    if (!schemeOk) return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * Whether a social login may create an account: only when policy allows it and the owner has already
 * installed. While a fresh Studio has no account (`installRequired`), /install with the setup code
 * creates the first one, so no social callback may take it first. Every social adapter (Marketplace
 * broker, direct providers) passes its creation policy through this.
 */
export async function socialAccountCreationAllowed(
  allowNewUsers: boolean,
  installRequired: (() => Promise<boolean>) | undefined,
): Promise<boolean> {
  return allowNewUsers && !(await installRequired?.());
}

/** Same-origin path only — reject anything a caller could plant in `return_to` (open-redirect guard). */
export function normalizeReturnTo(requested: string | null | undefined): string {
  const value = requested?.trim();
  if (!value) return "/";
  if (!value.startsWith("/") || value.startsWith("//")) return "/";
  // A backslash is re-parsed as "/" by the WHATWG URL parser, so "/\evil" escapes
  // off-site as protocol-relative "//evil".
  if (value.includes("\\")) return "/";
  // Reject control chars (CR/LF/NUL/DEL/...) that could split the Location header.
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return "/";
  }
  return value;
}

/** Absolute redirect to /login with non-sensitive reason flags only — never PII. The user has no session yet. */
function buildOAuthLoginRedirect(appOrigin: string, query: Record<string, string>): string {
  const url = new URL("/login", appOrigin);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  return url.toString();
}

/**
 * The verified profile the ladder trusts. Adapter contract, fail closed:
 * `sub` non-empty (keys the identity row); `email` optional (ladder refuses when
 * absent); `emailVerified` false unless the provider explicitly asserts it — a
 * wrongly-true value lets an unverified social account take over a password
 * account (defeats Policy B).
 */
export interface OAuthProfile {
  sub: string;
  email?: string;
  emailVerified: boolean;
  name?: string;
  givenName?: string;
}

export interface OAuthAdapter<Config, Token> {
  /** Stable provider id — Redis key namespace, the `provider` column, and the login-redirect flag. */
  provider: string;
  /**
   * Server-to-server code→token exchange. Returns null on any failure. `state` is the
   * flow's validated state, for providers that bind the code to it.
   */
  exchangeCode(config: Config, params: { code: string; verifier: string; state: string }): Promise<Token | null>;
  /**
   * Read the verified profile out of the token. MUST perform every authenticity
   * check (signature, or aud/iss/exp for a TLS server-to-server exchange) before
   * returning; a decoded-but-unvalidated profile is a security defect. Null on any
   * malformed token or failed check.
   */
  readProfile(token: Token): OAuthProfile | null;
  /** Pick a display name for a newly-created OAuth user. */
  deriveUserName(profile: OAuthProfile, email: string): string;
  /** The provider email needs a separate mailbox proof before the ordinary verified-email ladder. */
  confirmEmailByMail?: true;
  /**
   * Set only for a provider whose email claim is NOT proof that the user owns the
   * address (today: `marketplace`). The ladder then never matches or links by
   * email: after the identity match it asks this lookup for the account the
   * provider identity is already linked to, refuses on any email collision, and
   * never creates an account. Absent → the email ladder below, and a verified email
   * claim for the account's own address proves its mailbox at the identity match.
   * The returned account is the one a trusted link (for `marketplace`, a `migration`
   * link) already ties to this identity; that link is the proof, so the ladder signs
   * it in unless it is disabled, whatever its `email_verified`.
   */
  findLinkedUser?(pool: PgPool, sub: string): Promise<{ userId: string; disabled: boolean } | null>;
  /**
   * `findLinkedUser` providers only: the account this identity is connected to by a link that is NOT
   * proof (for `marketplace`, the `email_match` link an admin Sync writes). Never signed in from here:
   * the customer is sent to the sign-in that works for that account instead of being told it is not
   * linked.
   */
  findUnprovedLinkedUser?(pool: PgPool, sub: string): Promise<{ userId: string; disabled: boolean } | null>;
  /**
   * `findLinkedUser` providers only: on a sign-in the visitor asked for (never a silent one), make the
   * linked account an identity has none of yet, instead of refusing it (for `marketplace`, the
   * self-heal). Whatever it answers, the ladder reads `findLinkedUser` again before it decides.
   */
  healUnlinkedUser?(pool: PgPool, identity: { sub: string; email: string }): Promise<OAuthHealOutcome>;
  /**
   * `findLinkedUser` providers only: told of every refusal of an identity whose email already has an
   * account it is not trusted to sign in to, so an admin can find that customer and link the two (for
   * `marketplace`, "Needs linking"). Must not throw; the refusal is answered the same either way.
   */
  reportUnlinkedSignIn?(
    pool: PgPool,
    identity: { sub: string; email: string; reason: OAuthUnlinkedSignInReason },
  ): Promise<void>;
}

interface OAuthIdentityRow {
  user_id: string;
  disabled: boolean;
  email_verified: boolean;
}
interface ExistingUserRow {
  id: string;
  name: string | null;
  email: string;
  email_verified: boolean;
  disabled: boolean;
}

export interface ResolveOAuthCallbackParams<Config, Token> {
  adapter: OAuthAdapter<Config, Token>;
  pool: PgPool;
  redis: OAuthStateStore;
  config: Config;
  code: string;
  state: string;
  /** The state value from the browser's cookie — must equal `state` (CSRF bind). */
  cookieState: string | null;
  appOrigin: string;
  /**
   * Sets the session cookie for `userId` and 302s to `redirectTo` (a top-level nav, never JSON).
   * `accountCreated` is true only when step 6 created the account in this callback. Injected for testability.
   */
  issueSession: (
    userId: string,
    redirectTo: string,
    accountCreated: boolean,
    stateRecord: OAuthStateRecord,
  ) => Promise<Response>;
  /** Fixed native callback exit. Ordinary browser and Marketplace flows leave this absent. */
  refusal?: (reason: string) => Response;
  /**
   * True when a refusal for this (consumed, validated) state must not show a
   * notice: the visitor goes back to `returnTo` as a guest instead of /login. For
   * flows the user never asked for, such as a silent sign-in attempt.
   */
  refuseQuietly?: (stateRecord: OAuthStateRecord) => boolean;
  /** Account creation policy from trusted server configuration. Existing identities and email matches may still sign in. */
  allowNewUsers?: boolean;
  /**
   * Fire-and-forget notice that a session was issued for a user — the Marketplace's
   * "this customer signed in to Studio" notice, which fills the broker's Accepted /
   * Last sign-in. Called only after a successful sign-in (a refusal never reaches it),
   * never awaited; it must never throw or block.
   */
  notifySignedIn?: (userId: string) => void;
  /**
   * Writes what a new account records at its creation (its ad conversions), inside the
   * transaction that creates the account in step 6, so the two commit together or not at all.
   */
  recordAccountCreated?: (client: Pick<PgPool, "query">, userId: string) => Promise<void>;
  /** Starts the adapter's mailbox proof. Null preserves the current refusal (delivery failed/unavailable). */
  startEmailConfirmation?: (input: {
    profile: OAuthProfile;
    email: string;
    stateRecord: OAuthStateRecord;
    respond: () => Response;
  }) => Promise<Response | null>;
}

export interface ResolveOAuthProfileParams<Config, Token>
  extends Pick<
    ResolveOAuthCallbackParams<Config, Token>,
    | "adapter"
    | "pool"
    | "appOrigin"
    | "issueSession"
    | "allowNewUsers"
    | "notifySignedIn"
    | "recordAccountCreated"
    | "startEmailConfirmation"
  > {
  profile: OAuthProfile;
  stateRecord: OAuthStateRecord;
  returnTo: string;
  quiet: boolean;
  refusal?: (reason: string) => Response;
  refuse: (query: Record<string, string>) => Response;
  fail: (reason: string) => Response;
  /** False for mailbox confirmation: it must not repair a legacy identity attached to an unverified account. */
  proveUnverifiedIdentityAccount?: boolean;
}

/**
 * The account-resolution decision ladder (provider-agnostic). Assumes code/state present:
 *   0. CSRF: state cookie must equal the state param.
 *   1. Single-use: atomic `getdel` of the Redis state.
 *   2. Exchange the code + read the verified profile (adapter).
 *   3. No-email guard.
 *   4. Provider-identity match → login (refuse if disabled). An account whose own email is unverified is
 *      verified and signed in when a provider whose email claim is proof asserts the account's own address
 *      verified; otherwise it is refused and the customer verifies the address the ordinary way.
 *   4b. Adapters with `findLinkedUser` only: an already-linked account → write the identity + login (refuse
 *       if disabled). The trusted link is the proof, so the account's own `email_verified` plays no part.
 *       Step 4 accepts the same link later. An account connected only by an unproved link
 *       (`findUnprovedLinkedUser`) is never signed in: its customer is sent to "Verify your access"
 *       when it is claimed, else to the page that names the sign-in that works for it.
 *   5. Else email match → collision ladder: no email linking for the adapter → the account's own sign-in page
 *      (a silent attempt: refuse); unverified profile →
 *      Policy B refuse; unverified account → refuse the same way; disabled → refuse; an account with a
 *      Marketplace `migration` link → refuse; else LINK + login.
 *   6. Else create (verified email only) + identity + team; on a create-race re-read and re-run step 5.
 *      Adapters with `findLinkedUser` never create here: a sign-in the visitor asked for runs `healUnlinkedUser`
 *      and reads the link again; a silent attempt, or an adapter without one, is refused (`account_not_linked`).
 */
export async function resolveOAuthCallback<Config, Token>(
  params: ResolveOAuthCallbackParams<Config, Token>,
): Promise<Response> {
  const { adapter, redis, config, code, state, cookieState, appOrigin } = params;
  const refusal = params.refusal;
  let refuse = refusal
    ? (query: Record<string, string>) => refusal(query.reason ?? query[adapter.provider] ?? "provider_error")
    : (query: Record<string, string>) => Response.redirect(buildOAuthLoginRedirect(appOrigin, query), 302);
  const fail = (reason: string) => refuse({ [adapter.provider]: "failed", reason });

  // 0. Login-CSRF: the callback must come from the browser that started the flow.
  if (!cookieState || cookieState !== state) return fail("state_mismatch");

  // 1. Single-use read+delete so a captured callback can't be replayed and two concurrent callbacks can't both pass.
  const raw = await redis.getdel(oauthStateKey(adapter.provider, state));
  if (!raw) return fail("state_expired"); // expired, already used, or forged
  let stateRecord: OAuthStateRecord;
  try {
    stateRecord = JSON.parse(raw) as OAuthStateRecord;
  } catch {
    return fail("invalid_state");
  }
  // Validate the parsed record's field types before consuming it. We always write
  // `verifier` and `returnTo` as strings, so anything else is a forged/corrupted
  // value that must fail closed here — not reach the adapter with a non-string
  // verifier, nor `normalizeReturnTo`, whose `.trim()` would throw a 500 on a
  // non-string returnTo instead of the invalid_state redirect.
  if (
    !stateRecord ||
    typeof stateRecord.verifier !== "string" ||
    stateRecord.verifier.length === 0 ||
    typeof stateRecord.returnTo !== "string"
  ) {
    return fail("invalid_state");
  }
  if (
    refusal &&
    (!state.startsWith(NATIVE_OAUTH_STATE_PREFIX) ||
      typeof stateRecord.codeChallenge !== "string" ||
      !isPkceChallenge(stateRecord.codeChallenge))
  ) {
    return fail("invalid_state");
  }
  const returnTo = normalizeReturnTo(stateRecord.returnTo);
  const quiet = params.refuseQuietly?.(stateRecord) === true;
  if (refusal) {
    // Native attempts keep one fixed callback exit for every post-state refusal.
  } else if (quiet) {
    refuse = () => Response.redirect(new URL(returnTo, appOrigin).toString(), 302);
  } else {
    // A refusal must not lose the page the visitor was trying to reach: the login
    // page carries it and resumes it after the next successful sign-in.
    refuse = (query: Record<string, string>) =>
      Response.redirect(buildOAuthLoginRedirect(appOrigin, returnTo === "/" ? query : { ...query, returnTo }), 302);
  }

  // 2. Exchange + verified profile.
  const token = await adapter.exchangeCode(config, { code, verifier: stateRecord.verifier, state });
  if (!token) return fail("token_exchange");
  const profile = adapter.readProfile(token);
  if (!profile) return fail("bad_id_token");
  // Defense in depth: the ladder keys on `sub`, so an empty sub fails closed here rather than trusting every adapter.
  if (!profile.sub) return fail("bad_id_token");

  // 3. No-email guard.
  const email = profile.email?.trim().toLowerCase();
  if (!email) return fail("no_email");

  return resolveOAuthProfile({
    ...params,
    profile,
    stateRecord,
    returnTo,
    quiet,
    refuse,
    fail,
  });
}

/** The shared post-profile account ladder used by the OAuth callback and mailbox confirmation. */
export async function resolveOAuthProfile<Config, Token>(
  params: ResolveOAuthProfileParams<Config, Token>,
): Promise<Response> {
  const { adapter, pool, appOrigin, issueSession, profile, stateRecord, returnTo, quiet, refuse, fail } = params;
  const refusal = params.refusal;
  const email = profile.email?.trim().toLowerCase();
  if (!profile.sub || !email) return fail(!profile.sub ? "bad_id_token" : "no_email");

  // Built via URL so the fixed appOrigin authority always wins over the validated returnTo path.
  const successRedirect = new URL(returnTo, appOrigin).toString();
  // Every successful sign-in goes through here; refusals never do.
  const signIn = async (userId: string, accountCreated = false): Promise<Response> => {
    // A claimed account opens only to proof of its mailbox. A provider whose email claim is proof
    // (no `findLinkedUser`, the same test step 4 uses to verify an account) asserting the account's
    // own address verified is that proof, and ends the claim. Anything else, the Marketplace
    // session included, goes to "Verify your access" instead of a session.
    if (await accessClaimPending(pool, userId)) {
      const proved =
        !adapter.findLinkedUser &&
        profile.emailVerified &&
        (await clearAccessClaimByVerifiedEmail(pool, userId, email));
      if (!proved)
        return refusal
          ? refusal("verify_access")
          : Response.redirect(new URL(VERIFY_ACCESS_PATH, appOrigin).toString(), 302);
    }
    const response = await issueSession(userId, successRedirect, accountCreated, stateRecord);
    // The sign-in succeeded, so the customer is in: tell whoever counts sign-ins.
    // Never awaited — a slow or failing notice must not hold the sign-in back.
    params.notifySignedIn?.(userId);
    return response;
  };

  // 4. Provider-identity match → returning login. Resolve `disabled` in the same
  // query and refuse here — otherwise issueSession's `disabled = FALSE` filter
  // finds no row and 500s instead of the account_disabled redirect.
  const identity = await pool.query<OAuthIdentityRow>(
    `SELECT i.user_id, u.disabled, u.email_verified
       FROM user_oauth_identities i
       JOIN users u ON u.id = i.user_id
      WHERE i.provider = $1 AND i.provider_user_id = $2`,
    [adapter.provider, profile.sub],
  );
  const identityRow = identity.rows[0];
  if (identityRow) {
    if (identityRow.disabled) return fail("account_disabled");
    // `users.email_verified` is the account's own proof, so no provider opens an unproved account.
    // Before this guard, step 5 linked social identities into unverified password accounts, so such
    // accounts exist. A provider whose email claim is proof (no `findLinkedUser`), asserting the
    // account's own address verified, proves the mailbox — so it verifies the account and signs in.
    // Anything else refuses, and the customer verifies the address the ordinary way.
    // A password set while the address was unproved was never usable (login refuses an unverified
    // account) and may be someone else's planted one, so proving the mailbox here clears it: the
    // owner can set one through the password reset, which works once the account is verified.
    // The marketing visits linked while it was unproved may be the planter's too, so the same
    // statement drops them, as an account claim does (`claimAccountInTransaction`); the session
    // issued next links the owner's own visit.
    if (!identityRow.email_verified) {
      // The Marketplace broker's session proves identity with the `migration` link, not with
      // `users.email_verified` (accounts migrated before it was set TRUE are still unverified).
      // Step 4b writes this identity on the first sign-in, so from the second one on this branch is
      // what the customer lands on; only accept the link when it resolves to the very account
      // behind the identity row.
      if (adapter.findLinkedUser) {
        const linked = await adapter.findLinkedUser(pool, profile.sub);
        if (linked && !linked.disabled && linked.userId === identityRow.user_id) return signIn(identityRow.user_id);
        return refuse({ [adapter.provider]: "link_password_required" });
      }
      if (!profile.emailVerified || params.proveUnverifiedIdentityAccount === false) {
        return refuse({ [adapter.provider]: "link_password_required" });
      }
      const proved = await pool.query<{ proved: number }>(
        `WITH proved AS (
           UPDATE users
              SET email_verified = TRUE, password_hash = NULL, verification_token = NULL, verification_token_created_at = NULL
            WHERE id = $1 AND email = $2 AND disabled = FALSE AND email_verified = FALSE
           RETURNING id
         ), unproved_visits AS (
           DELETE FROM user_marketing_visitors v USING proved p WHERE v.user_id = p.id
         ), unproved_ad_click AS (
           DELETE FROM openai_ads_leads l USING proved p WHERE l.user_id = p.id
         ), unproved_ad_conversions AS (
           DELETE FROM ad_conversions c USING proved p WHERE c.user_id = p.id
         )
         SELECT count(*)::int AS proved FROM proved`,
        [identityRow.user_id, email],
      );
      if ((proved.rows[0]?.proved ?? 0) === 0) return refuse({ [adapter.provider]: "link_password_required" });
    }
    return signIn(identityRow.user_id);
  }

  // Attach the provider identity to `candidateUserId`, then return the user_id that
  // ACTUALLY owns it. `ON CONFLICT (provider, provider_user_id) DO NOTHING` means a
  // row a concurrent first-login inserted between step 4 and here wins, so the
  // session must follow that row's owner, never the candidate we tried to attach.
  // Deterministically that is the same user — `(provider, sub)` maps to one
  // verified email and `users.email` is UNIQUE — so the read-back is a no-op
  // except under a race, where it is a cheap SELECT that removes all doubt.
  const attachIdentityOwner = async (candidateUserId: string, db: Pick<PgPool, "query"> = pool): Promise<string> => {
    await db.query(
      `INSERT INTO user_oauth_identities (user_id, provider, provider_user_id, email)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (provider, provider_user_id) DO NOTHING`,
      [candidateUserId, adapter.provider, profile.sub, email],
    );
    const owner = await db.query<{ user_id: string }>(
      `SELECT user_id FROM user_oauth_identities WHERE provider = $1 AND provider_user_id = $2`,
      [adapter.provider, profile.sub],
    );
    return owner.rows[0]?.user_id ?? candidateUserId;
  };

  // 4b. The account this identity is already linked to outside user_oauth_identities.
  // The link itself is the proof of identity, so neither the email nor `users.email_verified`
  // plays a part here (step 5 is what keeps a social sign-in from linking in by email). The adapter resolves
  // only through a trusted link: `findMarketplaceLinkedUser` matches `link_source = 'migration'`,
  // and the Marketplace issues a session only to an account whose mailbox it verified.
  if (adapter.findLinkedUser) {
    const linked = await adapter.findLinkedUser(pool, profile.sub);
    if (linked) {
      if (linked.disabled) return fail("account_disabled");
      return signIn(await attachIdentityOwner(linked.userId));
    }
    // Connected, but by a link that proves nothing (an admin Sync of a customer who already had a
    // Studio account). Step 5 would refuse it as "not linked yet", which is false and leaves the
    // customer nowhere, so say how to get in instead. Never quietly: this customer can only sign in
    // another way, and the page says which. No session, and no link or identity is written.
    const unproved = await adapter.findUnprovedLinkedUser?.(pool, profile.sub);
    if (unproved) {
      if (unproved.disabled) return fail("account_disabled");
      await adapter.reportUnlinkedSignIn?.(pool, { sub: profile.sub, email, reason: "unproved_link" });
      const page = (await accessClaimPending(pool, unproved.userId))
        ? VERIFY_ACCESS_PATH
        : CONNECTED_ACCOUNT_SIGN_IN_PATH;
      return Response.redirect(new URL(page, appOrigin).toString(), 302);
    }
  }

  // Link to an existing account + login, applying the collision ladder (Policy B +
  // disabled). Shared by the email-match path (5) and the create-race fallback (6).
  const linkExistingAndLogin = async (user: ExistingUserRow): Promise<Response> => {
    // The provider's email claim is not proof of ownership, so a same-email account
    // is never linked or logged in from it. The existing notice copy asks the user to
    // sign in with their own credentials instead.
    // A sign-in the visitor asked for goes to the page that names the sign-in that works for that account.
    if (adapter.findLinkedUser) {
      if (!user.disabled) {
        await adapter.reportUnlinkedSignIn?.(pool, { sub: profile.sub, email, reason: "email_not_linked" });
      }
      if (quiet) return refuse({ [adapter.provider]: "link_password_required", reason: "email_not_linked" });
      return Response.redirect(new URL(CONNECTED_ACCOUNT_SIGN_IN_PATH, appOrigin).toString(), 302);
    }
    // Policy B: an unverified email must not link or log in — that is account takeover. Sign in with the password first.
    if (!profile.emailVerified) {
      if (adapter.confirmEmailByMail && params.startEmailConfirmation) {
        const confirmation = await params.startEmailConfirmation({
          profile,
          email,
          stateRecord,
          respond: () => refuse({ [adapter.provider]: "check_email" }),
        });
        if (confirmation) return confirmation;
      }
      return refuse({ [adapter.provider]: "link_password_required" });
    }
    // The other half of Policy B: an account whose own mailbox nobody proved may have been planted
    // under this email (a password signup, a migrated Marketplace row). Linking the real owner's
    // provider identity into it would hand them the planter's account.
    if (!user.email_verified) {
      return refuse({ [adapter.provider]: "link_password_required" });
    }
    if (user.disabled) return fail("account_disabled");
    // A Marketplace-migrated account is verified on the Marketplace's word and belongs to the
    // Marketplace user its `migration` link names. A matching email alone never hands it to a
    // social identity: the customer signs in with their Studio password or the Marketplace instead.
    const migrated = await pool.query(
      "SELECT 1 FROM marketplace_identities WHERE user_id = $1 AND link_source = $2 LIMIT 1",
      [user.id, MARKETPLACE_TRUSTED_LINK_SOURCE],
    );
    if ((migrated.rowCount ?? 0) > 0) {
      return refuse({ [adapter.provider]: "link_password_required", reason: "email_not_linked" });
    }
    return signIn(await attachIdentityOwner(user.id));
  };

  // 5. Email match — no `disabled` filter (email is UNIQUE; filtering would drop into create and hit the constraint).
  const existing = await pool.query<ExistingUserRow>(
    `SELECT id, name, email, email_verified, disabled FROM users WHERE email = $1`,
    [email],
  );
  const existingUser = existing.rows[0];
  if (existingUser) return linkExistingAndLogin(existingUser);

  // A provider without proof of email ownership never mints an account here: it only enters one that is
  // linked. A sign-in the visitor asked for may have the adapter make that link (`healUnlinkedUser`);
  // a silent attempt never creates an account nobody asked for, so it is refused.
  if (adapter.findLinkedUser) {
    if (quiet || !adapter.healUnlinkedUser) {
      return refuse({ [adapter.provider]: "failed", reason: "account_not_linked" });
    }
    const healed = await adapter.healUnlinkedUser(pool, { sub: profile.sub, email });
    // Read the link back whatever the answer: a concurrent sign-in of the same customer may have made it.
    const linked = await adapter.findLinkedUser(pool, profile.sub);
    if (linked) {
      if (linked.disabled) return fail("account_disabled");
      return signIn(await attachIdentityOwner(linked.userId));
    }
    const page = healed === "existing_account" ? CONNECTED_ACCOUNT_SIGN_IN_PATH : ACCOUNT_UNAVAILABLE_PATH;
    return Response.redirect(new URL(page, appOrigin).toString(), 302);
  }

  if (params.allowNewUsers === false) {
    return refuse({ [adapter.provider]: "failed", reason: "invite_required" });
  }

  // 6. Create an OAuth-only user (password_hash NULL → password login fails closed). Only a verified email may mint one.
  if (!profile.emailVerified) {
    if (adapter.confirmEmailByMail && params.startEmailConfirmation) {
      const confirmation = await params.startEmailConfirmation({
        profile,
        email,
        stateRecord,
        respond: () => refuse({ [adapter.provider]: "check_email" }),
      });
      if (confirmation) return confirmation;
    }
    return refuse({ [adapter.provider]: "email_unverified" });
  }
  const name = adapter.deriveUserName(profile, email);
  // The account and its identity commit together: an account left without its
  // identity could never be reached again by a provider that refuses email links.
  const client = await pool.connect();
  let userId: string | undefined;
  let ownerUserId = "";
  try {
    await client.query("BEGIN");
    const created = await client.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, name, email_verified)
       VALUES ($1, NULL, $2, TRUE)
       ON CONFLICT (email) DO NOTHING
       RETURNING id`,
      [email, name],
    );
    userId = created.rows[0]?.id;
    // We won the UNIQUE-email create, so no other account can hold this identity;
    // the read-back is a defensive no-op that returns `userId`, kept for parity with
    // the link path so the session always follows the identity's true owner.
    if (userId) {
      ownerUserId = await attachIdentityOwner(userId, client);
      await params.recordAccountCreated?.(client, ownerUserId);
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  if (!userId) {
    // A concurrent create won the INSERT: re-read and re-run the step-5 collision ladder rather than blind-linking.
    const raced = await pool.query<ExistingUserRow>(
      `SELECT id, name, email, email_verified, disabled FROM users WHERE email = $1`,
      [email],
    );
    const racedUser = raced.rows[0];
    if (!racedUser) return fail("user_create_failed");
    return linkExistingAndLogin(racedUser);
  }
  // Give the new user a personal workspace so project-scoped routes resolve. If
  // this throws, the account+identity are already committed (the team is outside that transaction), but
  // the production `issueSession` (issueSessionResponse) re-ensures the team
  // idempotently, so a retry lands on the step-4 identity match and self-heals.
  await ensureUserHasTeam(pool, { userId: ownerUserId, name, email });
  return signIn(ownerUserId, true);
}
