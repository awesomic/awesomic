/**
 * Direct social login providers — Google, LinkedIn and Facebook signed in through Studio's own
 * provider apps, with no Marketplace hop. Each provider is a thin {@link OAuthAdapter} over the
 * shared ladder in `oauth-core.ts`: this module owns only the provider protocol (authorize URL,
 * server-side code exchange, verified profile). Login only — provider tokens are never stored.
 *
 * - Google: OIDC with S256 PKCE and a nonce; the ID token is verified against Google's JWKS.
 * - LinkedIn: OIDC ("Sign In with LinkedIn using OpenID Connect"). Its discovery document
 *   advertises no PKCE and no nonce claim, so the flow is bound by the state cookie and the
 *   client-secret exchange; the ID token is verified against LinkedIn's JWKS. Its `sub` is
 *   pairwise (scoped to the LinkedIn app).
 * - Facebook: OAuth 2 + Graph `/me` signed with `appsecret_proof`. There is no ID token, and the
 *   Graph `email` field carries no documented verification guarantee, so it is never treated as
 *   proof of the mailbox: the ladder lets a Facebook identity into the account it is linked to,
 *   and refuses to create or link an account from its email.
 *
 * Each provider is inert (null config) until both of its credentials are set.
 */

import { createHash, createHmac } from "node:crypto";
import type { OAuthAdapter, OAuthProfile } from "@/auth/oauth/oauth-core.ts";
import { createJwksKeySource, type JwksKeySource, verifyOidcIdToken } from "@/auth/oauth/oidc-id-token.ts";
import type { SignInMethod } from "@/auth/sign-in-record.ts";
import { createLogger } from "@/shared/logger.ts";

const log = createLogger("direct-login");
const warnedIncompleteProviders = new Set<DirectLoginProvider>();

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** The providers Studio signs in with directly. Closed set; each is also a `SignInMethod`. */
export const DIRECT_LOGIN_PROVIDERS = ["google", "linkedin", "facebook"] as const satisfies readonly SignInMethod[];
export type DirectLoginProvider = (typeof DIRECT_LOGIN_PROVIDERS)[number];

export function isDirectLoginProvider(value: string): value is DirectLoginProvider {
  return (DIRECT_LOGIN_PROVIDERS as readonly string[]).includes(value);
}

/** Studio's own app credentials for one provider. */
export interface DirectLoginConfig {
  clientId: string;
  clientSecret: string;
}

/** Env names per provider; both must be set or the provider stays off. */
const CONFIG_ENV: Record<DirectLoginProvider, { clientId: string; clientSecret: string }> = {
  google: { clientId: "GOOGLE_OAUTH_CLIENT_ID", clientSecret: "GOOGLE_OAUTH_CLIENT_SECRET" },
  linkedin: { clientId: "LINKEDIN_OAUTH_CLIENT_ID", clientSecret: "LINKEDIN_OAUTH_CLIENT_SECRET" },
  facebook: { clientId: "FACEBOOK_OAUTH_CLIENT_ID", clientSecret: "FACEBOOK_OAUTH_CLIENT_SECRET" },
};

export function loadDirectLoginConfig(
  provider: DirectLoginProvider,
  env: Record<string, string | undefined> = process.env,
): DirectLoginConfig | null {
  const names = CONFIG_ENV[provider];
  const clientId = env[names.clientId]?.trim() ?? "";
  const clientSecret = env[names.clientSecret]?.trim() ?? "";
  if (!clientId && !clientSecret) return null;
  if (!clientId || !clientSecret) {
    if (!warnedIncompleteProviders.has(provider)) {
      warnedIncompleteProviders.add(provider);
      log.warn("direct login provider is off because its credentials are incomplete", { provider });
    }
    return null;
  }
  return { clientId, clientSecret };
}

const GOOGLE_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"] as const;

const LINKEDIN_AUTHORIZE_URL = "https://www.linkedin.com/oauth/v2/authorization";
const LINKEDIN_TOKEN_URL = "https://www.linkedin.com/oauth/v2/accessToken";
const LINKEDIN_JWKS_URL = "https://www.linkedin.com/oauth/openid/jwks";
const LINKEDIN_ISSUERS = ["https://www.linkedin.com/oauth"] as const;

/** One pinned Graph version for the dialog, the token exchange and `/me`. */
const FACEBOOK_GRAPH_VERSION = "v25.0";
const FACEBOOK_AUTHORIZE_URL = `https://www.facebook.com/${FACEBOOK_GRAPH_VERSION}/dialog/oauth`;
const FACEBOOK_TOKEN_URL = `https://graph.facebook.com/${FACEBOOK_GRAPH_VERSION}/oauth/access_token`;
const FACEBOOK_ME_URL = `https://graph.facebook.com/${FACEBOOK_GRAPH_VERSION}/me`;

const EXCHANGE_TIMEOUT_MS = 15_000;

/**
 * The OIDC nonce of a flow, derived from its server-side PKCE verifier so the state record needs
 * no second secret. Domain-separated from the S256 challenge, which is the verifier's plain hash.
 */
export function oidcNonceFor(verifier: string): string {
  return createHash("sha256").update(`oidc-nonce:${verifier}`).digest("base64url");
}

/** The provider's authorize URL for one flow: `pkce` is the pair `generatePkcePair` made for it. */
export function buildDirectAuthorizeUrl(
  provider: DirectLoginProvider,
  config: DirectLoginConfig,
  flow: { state: string; pkce: { verifier: string; challenge: string }; redirectUri: string },
): string {
  if (provider === "google") {
    const url = new URL(GOOGLE_AUTHORIZE_URL);
    url.searchParams.set("client_id", config.clientId);
    url.searchParams.set("redirect_uri", flow.redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", "openid email profile");
    url.searchParams.set("state", flow.state);
    url.searchParams.set("code_challenge", flow.pkce.challenge);
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("nonce", oidcNonceFor(flow.pkce.verifier));
    // Lets a person with several Google accounts pick the one for Studio.
    url.searchParams.set("prompt", "select_account");
    return url.toString();
  }
  if (provider === "linkedin") {
    const url = new URL(LINKEDIN_AUTHORIZE_URL);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", config.clientId);
    url.searchParams.set("redirect_uri", flow.redirectUri);
    url.searchParams.set("state", flow.state);
    url.searchParams.set("scope", "openid profile email");
    return url.toString();
  }
  const url = new URL(FACEBOOK_AUTHORIZE_URL);
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", flow.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", "email,public_profile");
  url.searchParams.set("state", flow.state);
  return url.toString();
}

/** POST a form to a token endpoint; the parsed JSON object, or null on any failure. Bodies are never logged. */
async function postTokenForm(
  provider: DirectLoginProvider,
  tokenUrl: string,
  form: Record<string, string>,
  doFetch: FetchLike,
): Promise<Record<string, unknown> | null> {
  let res: Response;
  try {
    res = await doFetch(tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
    });
  } catch (err) {
    log.warn("direct login token exchange failed", { provider, error: String(err) });
    return null;
  }
  if (!res.ok) {
    const bodyLength = (await res.text().catch(() => "")).length;
    log.warn("direct login token exchange non-2xx", { provider, status: res.status, bodyLength });
    return null;
  }
  const json = (await res.json().catch(() => null)) as unknown;
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    log.warn("direct login token response malformed", { provider });
    return null;
  }
  return json as Record<string, unknown>;
}

/** An OIDC `email_verified` claim: true only when the provider asserts it (LinkedIn sends the string). */
function claimAssertsVerified(value: unknown): boolean {
  return value === true || value === "true";
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** The ladder's profile from verified OIDC claims. */
function profileFromClaims(claims: Record<string, unknown>): OAuthProfile {
  return {
    sub: claims.sub as string,
    email: optionalString(claims.email),
    emailVerified: claimAssertsVerified(claims.email_verified),
    name: optionalString(claims.name),
    givenName: optionalString(claims.given_name),
  };
}

/** Facebook's `appsecret_proof`: the access token's HMAC-SHA256 under the app secret, in hex. */
export function facebookAppSecretProof(accessToken: string, appSecret: string): string {
  return createHmac("sha256", appSecret).update(accessToken).digest("hex");
}

async function readFacebookProfile(
  config: DirectLoginConfig,
  accessToken: string,
  doFetch: FetchLike,
): Promise<OAuthProfile | null> {
  const url = new URL(FACEBOOK_ME_URL);
  url.searchParams.set("fields", "id,name,first_name,email");
  url.searchParams.set("appsecret_proof", facebookAppSecretProof(accessToken, config.clientSecret));
  let res: Response;
  try {
    // The token rides in the header, never the URL.
    res = await doFetch(url, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
      signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
    });
  } catch (err) {
    log.warn("facebook profile read failed", { error: String(err) });
    return null;
  }
  if (!res.ok) {
    await res.body?.cancel();
    log.warn("facebook profile read non-2xx", { status: res.status });
    return null;
  }
  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!json || typeof json !== "object" || Array.isArray(json)) return null;
  // Graph ids are decimal strings; anything else is not a Facebook user.
  const id = typeof json.id === "string" && /^\d{1,32}$/.test(json.id) ? json.id : "";
  if (!id) return null;
  return {
    sub: id,
    email: optionalString(json.email),
    // No documented verification guarantee for the Graph email: never proof of the mailbox.
    emailVerified: false,
    name: optionalString(json.name),
    givenName: optionalString(json.first_name),
  };
}

function deriveDirectLoginUserName(profile: OAuthProfile, email: string): string {
  return profile.name?.trim() || profile.givenName?.trim() || email.split("@")[0] || "there";
}

export interface DirectLoginAdapterDeps {
  doFetch?: FetchLike;
  /** The provider's JWKS key source (OIDC providers); defaults to a cached fetch of its published set. */
  keys?: JwksKeySource;
}

const defaultKeySources = new Map<string, JwksKeySource>();

function defaultKeys(jwksUrl: string): JwksKeySource {
  let keys = defaultKeySources.get(jwksUrl);
  if (!keys) {
    keys = createJwksKeySource(jwksUrl);
    defaultKeySources.set(jwksUrl, keys);
  }
  return keys;
}

/**
 * The adapter for one provider. Every authenticity check (ID-token signature and claims, or the
 * signed Graph read) runs in `exchangeCode`, which is async; it hands the ladder an already
 * verified profile, so `readProfile` only passes it through.
 */
export function makeDirectLoginAdapter(
  provider: DirectLoginProvider,
  redirectUri: string,
  deps: DirectLoginAdapterDeps = {},
): OAuthAdapter<DirectLoginConfig, OAuthProfile> {
  const doFetch = deps.doFetch ?? fetch;
  async function exchangeCode(
    config: DirectLoginConfig,
    params: { code: string; verifier: string },
  ): Promise<OAuthProfile | null> {
    if (provider === "facebook") {
      const token = await postTokenForm(
        provider,
        FACEBOOK_TOKEN_URL,
        {
          client_id: config.clientId,
          client_secret: config.clientSecret,
          redirect_uri: redirectUri,
          code: params.code,
        },
        doFetch,
      );
      const accessToken = typeof token?.access_token === "string" ? token.access_token : "";
      if (!accessToken) return null;
      return readFacebookProfile(config, accessToken, doFetch);
    }
    const google = provider === "google";
    const form: Record<string, string> = {
      grant_type: "authorization_code",
      code: params.code,
      redirect_uri: redirectUri,
      client_id: config.clientId,
      client_secret: config.clientSecret,
    };
    if (google) form.code_verifier = params.verifier;
    const token = await postTokenForm(provider, google ? GOOGLE_TOKEN_URL : LINKEDIN_TOKEN_URL, form, doFetch);
    const idToken = typeof token?.id_token === "string" ? token.id_token : "";
    if (!idToken) return null;
    const claims = await verifyOidcIdToken(idToken, {
      issuers: google ? GOOGLE_ISSUERS : LINKEDIN_ISSUERS,
      audience: config.clientId,
      ...(google ? { nonce: oidcNonceFor(params.verifier) } : {}),
      keys: deps.keys ?? defaultKeys(google ? GOOGLE_JWKS_URL : LINKEDIN_JWKS_URL),
    });
    if (!claims) {
      log.warn("direct login id token rejected", { provider });
      return null;
    }
    return profileFromClaims(claims);
  }
  return {
    provider,
    ...(provider === "facebook" ? { confirmEmailByMail: true as const } : {}),
    exchangeCode,
    readProfile: (profile) => profile,
    deriveUserName: deriveDirectLoginUserName,
  };
}
