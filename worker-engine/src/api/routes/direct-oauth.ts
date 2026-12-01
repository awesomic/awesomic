/**
 * Direct social login routes: `GET /auth/{google,linkedin,facebook}/start` and `/callback`.
 * Start mints the state, a browser-bound state cookie and a PKCE verifier, then 302s to the
 * provider; the callback drives the shared ladder in `oauth-core.ts` with the provider's adapter
 * (`auth/oauth/direct-login-providers.ts`). No Marketplace hop in the browser or on the server.
 *
 * A provider is inert for web starts (404) until its own credentials, Redis and `PUBLIC_APP_URL` are
 * set; a native-marked start instead exits through the fixed native callback with a safe reason.
 */

import { randomBytes } from "node:crypto";
import type Redis from "ioredis";
import { isSecureCookieRequest } from "@/api/auth-cookies.ts";
import { nativeLoginCodeKey } from "@/api/routes/native-login-exchange.ts";
import { jsonResponse } from "@/api/utils.ts";
import { buildFacebookEmailConfirmationEmail } from "@/auth/auth-email.ts";
import {
  buildDirectAuthorizeUrl,
  DIRECT_LOGIN_PROVIDERS,
  type DirectLoginProvider,
  isDirectLoginProvider,
  loadDirectLoginConfig,
  makeDirectLoginAdapter,
} from "@/auth/oauth/direct-login-providers.ts";
import {
  buildEmailConfirmationUrl,
  createPendingEmailConfirmation,
  deletePendingEmailConfirmation,
  sha256Hex,
} from "@/auth/oauth/email-confirmation.ts";
import {
  buildOAuthStateCookie,
  generateOAuthState,
  generatePkcePair,
  isPkceChallenge,
  NATIVE_OAUTH_STATE_PREFIX,
  normalizeReturnTo,
  OAUTH_STATE_TTL_SECONDS,
  type OAuthStateRecord,
  oauthStateKey,
  readOAuthStateCookie,
  resolveOAuthAppOrigin,
  resolveOAuthCallback,
  socialAccountCreationAllowed,
} from "@/auth/oauth/oauth-core.ts";
import type { PgPool } from "@/db/pool.ts";
import { createEmailSenderFromEnv, type EmailSender } from "@/email/email-sender.ts";
import { createLogger } from "@/shared/logger.ts";

const log = createLogger("direct-oauth");
const DIRECT_OAUTH_PATH_PREFIX = "/api/auth";
const NATIVE_LOGIN_CODE_TTL_SECONDS = 60;

function buildDirectOAuthPath(provider: DirectLoginProvider, route: "start" | "callback"): string {
  return `${DIRECT_OAUTH_PATH_PREFIX}/${provider}/${route}`;
}

/**
 * Per-provider state cookie name, distinct from the broker's `somic_social_oauth_state_<p>`. Both
 * flows key their Redis state as `<provider>:oauth:state:<state>` (the ladder's namespace); the
 * random state and the cookie bind keep the two handshakes apart. `oauth-core` adds `__Host-` on https.
 */
function directStateCookieName(provider: DirectLoginProvider): string {
  return `somic_oauth_state_${provider}`;
}

/** The exact callback URL registered with each provider app. */
function buildDirectCallbackUrl(appOrigin: string, provider: DirectLoginProvider): string {
  return new URL(buildDirectOAuthPath(provider, "callback"), appOrigin).toString();
}

export function directLoginReady(provider: string, redis: Redis | undefined) {
  if (!isDirectLoginProvider(provider)) return null;
  const config = loadDirectLoginConfig(provider);
  const appOrigin = resolveOAuthAppOrigin();
  return config && redis && appOrigin ? { provider, config, redis, appOrigin } : null;
}

/** Same-origin direct start location when that provider's direct route would answer. */
export function directLoginStartLocation(provider: string, redis: Redis | undefined, returnTo: string): string | null {
  const ready = directLoginReady(provider, redis);
  return ready ? `${buildDirectOAuthPath(ready.provider, "start")}?return_to=${encodeURIComponent(returnTo)}` : null;
}

function directOAuthDisabledResponse(): Response {
  return jsonResponse({ error: "oauth_provider_not_configured" }, 404);
}

/** `/auth/<provider>/(start|callback)` → the provider, or null for anything off the closed list. */
function parseDirectProvider(req: Request): DirectLoginProvider | null {
  const segments = new URL(req.url).pathname.split("/");
  const provider = segments[segments.length - 2] ?? "";
  return isDirectLoginProvider(provider) ? provider : null;
}

/** A top-level navigation never ends on JSON: every failure lands on /login with a fixed reason code. */
function failureRedirect(appOrigin: string, provider: DirectLoginProvider, reason: string): Response {
  const url = new URL("/login", appOrigin);
  url.searchParams.set(provider, "failed");
  url.searchParams.set("reason", reason);
  return Response.redirect(url.toString(), 302);
}

/**
 * The provider's `error` on the callback as a fixed reason code. A person who closed the consent
 * screen gets `cancelled`; anything else is a provider failure. The raw value is never echoed.
 */
function providerErrorReason(error: string): string {
  // Google/Facebook: access_denied; LinkedIn: user_cancelled_login / user_cancelled_authorize.
  return error === "access_denied" || error.startsWith("user_cancelled") ? "cancelled" : "provider_error";
}

/** The one https exit intercepted by the iOS authentication sheet. */
function nativeExit(appOrigin: string, query: { code: string } | { error: string }): Response {
  const url = new URL("/api/auth/native/callback", appOrigin);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  return Response.redirect(url.toString(), 302);
}

/** Same availability predicate as the direct start route's non-404 path. */
export function configuredDirectLoginProviders(redis?: Redis): DirectLoginProvider[] {
  return DIRECT_LOGIN_PROVIDERS.filter((provider) => directLoginReady(provider, redis) !== null);
}

interface DirectOAuthHandlerDeps {
  pool: PgPool;
  /** The OAuth state store; when absent the routes are inert (404). */
  redis?: Redis;
  /** Issues the canonical session and 302s to `redirectTo`. `accountCreated`: the ladder created the account. */
  issueSession: (
    req: Request,
    userId: string,
    redirectTo: string,
    method: DirectLoginProvider,
    accountCreated: boolean,
  ) => Promise<Response>;
  /** Trusted server policy: false makes every social-login route inert. */
  socialLoginEnabled?: boolean;
  /** Trusted server policy: false keeps returning sign-ins but refuses first-user creation. */
  allowNewUsers?: boolean;
  /** True while a fresh Studio has no account: the callback must not create the first one (/install does). */
  installRequired?: () => Promise<boolean>;
  /** What an account the callback creates records with it (its ad conversions), in its creation transaction. */
  recordAccountCreated?: (client: Pick<PgPool, "query">, req: Request, userId: string) => Promise<void>;
  emailSender?: () => EmailSender | null;
}

export function createDirectOAuthHandlers(deps: DirectOAuthHandlerDeps) {
  const {
    pool,
    redis,
    issueSession,
    socialLoginEnabled = true,
    allowNewUsers = true,
    installRequired,
    recordAccountCreated,
    emailSender = createEmailSenderFromEnv,
  } = deps;

  /** GET /auth/{provider}/start. Unconfigured web starts 404; native starts exit through the native callback. */
  async function handleDirectStart(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const codeChallenge = url.searchParams.get("code_challenge");
    const nativeRequested = codeChallenge !== null;
    const appOrigin = resolveOAuthAppOrigin();
    if (!socialLoginEnabled)
      return nativeRequested && appOrigin
        ? nativeExit(appOrigin, { error: "provider_not_configured" })
        : directOAuthDisabledResponse();
    const provider = parseDirectProvider(req);
    if (!provider) return directOAuthDisabledResponse();
    const ready = directLoginReady(provider, redis);
    if (!ready) {
      return nativeRequested && appOrigin
        ? nativeExit(appOrigin, { error: "provider_not_configured" })
        : directOAuthDisabledResponse();
    }
    const { config, redis: stateStore } = ready;
    if (nativeRequested && !isPkceChallenge(codeChallenge ?? "")) {
      return nativeExit(ready.appOrigin, { error: "missing_params" });
    }

    const state = `${nativeRequested ? NATIVE_OAUTH_STATE_PREFIX : ""}${generateOAuthState()}`;
    // Google sends the S256 challenge and a nonce derived from the verifier; the others keep it unused.
    const pkce = generatePkcePair();
    const stateRecord: OAuthStateRecord = {
      verifier: pkce.verifier,
      returnTo: normalizeReturnTo(url.searchParams.get("return_to")),
      ...(nativeRequested ? { codeChallenge: codeChallenge as string } : {}),
    };
    try {
      await stateStore.set(oauthStateKey(provider, state), JSON.stringify(stateRecord), "EX", OAUTH_STATE_TTL_SECONDS);
    } catch (err) {
      log.warn("direct login start failed", { provider, error: String(err) });
      return nativeRequested
        ? nativeExit(ready.appOrigin, { error: "server_error" })
        : failureRedirect(ready.appOrigin, provider, "server_error");
    }
    const headers = new Headers({
      Location: buildDirectAuthorizeUrl(provider, config, {
        state,
        pkce,
        redirectUri: buildDirectCallbackUrl(ready.appOrigin, provider),
      }),
    });
    headers.append(
      "Set-Cookie",
      buildOAuthStateCookie({
        name: directStateCookieName(provider),
        state,
        secure: isSecureCookieRequest(req),
        ttlSeconds: OAUTH_STATE_TTL_SECONDS,
      }),
    );
    return new Response(null, { status: 302, headers });
  }

  /** GET /auth/{provider}/callback?code&state (public). Drives the shared ladder; inert 404 when unconfigured. */
  async function handleDirectCallback(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const state = url.searchParams.get("state");
    const native = state?.startsWith(NATIVE_OAUTH_STATE_PREFIX) === true;
    const appOrigin = resolveOAuthAppOrigin();
    if (!socialLoginEnabled)
      return native && appOrigin
        ? nativeExit(appOrigin, { error: "provider_not_configured" })
        : directOAuthDisabledResponse();
    const provider = parseDirectProvider(req);
    if (!provider) return directOAuthDisabledResponse();
    const config = loadDirectLoginConfig(provider);
    if (!appOrigin) return directOAuthDisabledResponse();
    if (!config || !redis)
      return native ? nativeExit(appOrigin, { error: "provider_not_configured" }) : directOAuthDisabledResponse();

    const providerError = url.searchParams.get("error");
    if (providerError) {
      return native
        ? nativeExit(appOrigin, { error: providerErrorReason(providerError) })
        : failureRedirect(appOrigin, provider, providerErrorReason(providerError));
    }
    const code = url.searchParams.get("code");
    if (!code || !state)
      return native
        ? nativeExit(appOrigin, { error: "missing_params" })
        : failureRedirect(appOrigin, provider, "missing_params");

    try {
      return await resolveOAuthCallback({
        adapter: makeDirectLoginAdapter(provider, buildDirectCallbackUrl(appOrigin, provider)),
        pool,
        redis,
        config,
        code,
        state,
        cookieState: readOAuthStateCookie(
          directStateCookieName(provider),
          req.headers.get("cookie"),
          isSecureCookieRequest(req),
        ),
        appOrigin,
        issueSession: async (userId, redirectTo, accountCreated, stateRecord) => {
          if (!native || !stateRecord.codeChallenge) {
            return issueSession(req, userId, redirectTo, provider, accountCreated);
          }
          const handoffCode = randomBytes(32).toString("base64url");
          await redis.set(
            nativeLoginCodeKey(handoffCode),
            JSON.stringify({
              userId,
              provider,
              challenge: stateRecord.codeChallenge,
              accountCreated,
            }),
            "EX",
            NATIVE_LOGIN_CODE_TTL_SECONDS,
          );
          return nativeExit(appOrigin, { code: handoffCode });
        },
        ...(native ? { refusal: (reason: string) => nativeExit(appOrigin, { error: reason }) } : {}),
        allowNewUsers: await socialAccountCreationAllowed(allowNewUsers, installRequired),
        startEmailConfirmation: async ({ profile, email, stateRecord, respond }) => {
          const pending = await createPendingEmailConfirmation({ redis, req, profile, email, stateRecord });
          if (pending.token) {
            const sender = emailSender();
            const confirmUrl = buildEmailConfirmationUrl(pending.token);
            if (!sender || !confirmUrl) {
              await deletePendingEmailConfirmation(redis, pending.record, sha256Hex(pending.token));
              log.warn("Facebook email confirmation unavailable");
              return null;
            }
            try {
              await sender.send({
                to: email,
                ...buildFacebookEmailConfirmationEmail(confirmUrl),
              });
            } catch (error) {
              await deletePendingEmailConfirmation(redis, pending.record, sha256Hex(pending.token));
              log.warn("Facebook email confirmation send failed", {
                error_name: error instanceof Error ? error.name : typeof error,
              });
              return null;
            }
          }
          const response = respond();
          const headers = new Headers(response.headers);
          if (pending.cookie) headers.append("Set-Cookie", pending.cookie);
          return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
        },
        ...(recordAccountCreated
          ? {
              recordAccountCreated: (client: Pick<PgPool, "query">, userId: string) =>
                recordAccountCreated(client, req, userId),
            }
          : {}),
      });
    } catch (err) {
      // The ladder redirects on logical failures; a thrown DB/Redis/session error must redirect too.
      log.warn("direct login callback failed", { provider, error: String(err) });
      return native
        ? nativeExit(appOrigin, { error: "server_error" })
        : failureRedirect(appOrigin, provider, "server_error");
    }
  }

  return { handleDirectStart, handleDirectCallback };
}
