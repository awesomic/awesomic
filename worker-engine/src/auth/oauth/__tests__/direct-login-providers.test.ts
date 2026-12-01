/**
 * Direct login provider protocol, no DB: which credentials turn a provider on, the authorize URL
 * each sends, and what each code exchange hands the ladder — a profile only after the provider's
 * own proof (a JWKS-verified ID token, or a Graph read signed with `appsecret_proof`). The upstream
 * is a mocked `fetch`; the ID tokens are really signed (`oidc-test-signer.ts`).
 */

import { beforeAll, describe, expect, test } from "bun:test";
import {
  buildDirectAuthorizeUrl,
  type DirectLoginAdapterDeps,
  type DirectLoginConfig,
  type DirectLoginProvider,
  facebookAppSecretProof,
  loadDirectLoginConfig,
  makeDirectLoginAdapter,
  oidcNonceFor,
} from "@/auth/oauth/direct-login-providers.ts";
import { createJwksKeySource, type JwksKeySource } from "@/auth/oauth/oidc-id-token.ts";
import { overrideLogLevelForTest } from "@/shared/logger.ts";
import { createOidcTestSigner, type OidcTestSigner } from "./oidc-test-signer.ts";

overrideLogLevelForTest("error");

const CONFIG: DirectLoginConfig = { clientId: "studio-client", clientSecret: "studio-secret" }; // gitleaks:allow — fixture
const REDIRECT = "https://studio.test/api/auth/google/callback";
const VERIFIER = "v".repeat(43);

let signer: OidcTestSigner;
let keys: JwksKeySource;

beforeAll(async () => {
  signer = await createOidcTestSigner();
  keys = createJwksKeySource("https://keys.test", async () => Response.json(signer.jwks));
});

interface Captured {
  url: string;
  init?: RequestInit;
}

/** A provider upstream: the token endpoint answers `token`, Graph `/me` answers `me`. */
function upstream(answers: { token?: () => Response; me?: () => Response }) {
  const calls: Captured[] = [];
  const doFetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.includes("/me?")) return answers.me?.() ?? new Response(null, { status: 500 });
    return answers.token?.() ?? new Response(null, { status: 500 });
  };
  return { calls, doFetch };
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function googleClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: "https://accounts.google.com",
    aud: CONFIG.clientId,
    sub: "google-sub-1",
    email: "Ada@Example.com",
    email_verified: true,
    name: "Ada Lovelace",
    iat: nowSeconds() - 5,
    exp: nowSeconds() + 300,
    nonce: oidcNonceFor(VERIFIER),
    ...overrides,
  };
}

function linkedinClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: "https://www.linkedin.com/oauth",
    aud: CONFIG.clientId,
    sub: "li-pairwise-1",
    email: "ada@example.com",
    email_verified: "true",
    given_name: "Ada",
    iat: nowSeconds() - 5,
    exp: nowSeconds() + 300,
    ...overrides,
  };
}

function exchange(provider: DirectLoginProvider, doFetch: NonNullable<DirectLoginAdapterDeps["doFetch"]>) {
  return makeDirectLoginAdapter(provider, REDIRECT, { doFetch, keys }).exchangeCode(CONFIG, {
    code: "auth-code",
    verifier: VERIFIER,
    state: "state-1",
  });
}

describe("loadDirectLoginConfig", () => {
  test("a provider is on only when both of its credentials are set", () => {
    expect(loadDirectLoginConfig("google", {})).toBeNull();
    expect(loadDirectLoginConfig("google", { GOOGLE_OAUTH_CLIENT_ID: "id" })).toBeNull();
    expect(loadDirectLoginConfig("google", { GOOGLE_OAUTH_CLIENT_SECRET: "s" })).toBeNull();
    expect(
      loadDirectLoginConfig("google", { GOOGLE_OAUTH_CLIENT_ID: " id ", GOOGLE_OAUTH_CLIENT_SECRET: "s" }),
    ).toEqual({ clientId: "id", clientSecret: "s" });
    // Each provider reads only its own names.
    expect(
      loadDirectLoginConfig("linkedin", { GOOGLE_OAUTH_CLIENT_ID: "id", GOOGLE_OAUTH_CLIENT_SECRET: "s" }),
    ).toBeNull();
    expect(
      loadDirectLoginConfig("facebook", { FACEBOOK_OAUTH_CLIENT_ID: "app", FACEBOOK_OAUTH_CLIENT_SECRET: "s" }),
    ).toEqual({ clientId: "app", clientSecret: "s" });
  });
});

describe("buildDirectAuthorizeUrl", () => {
  const challenge = new Bun.CryptoHasher("sha256").update(VERIFIER).digest("base64url");
  const flow = { state: "state-1", pkce: { verifier: VERIFIER, challenge }, redirectUri: REDIRECT };

  test("Google: OIDC scopes, the flow's S256 PKCE challenge, and the nonce derived from its verifier", () => {
    const url = new URL(buildDirectAuthorizeUrl("google", CONFIG, flow));
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(url.searchParams.get("scope")).toBe("openid email profile");
    expect(url.searchParams.get("client_id")).toBe(CONFIG.clientId);
    expect(url.searchParams.get("redirect_uri")).toBe(REDIRECT);
    expect(url.searchParams.get("state")).toBe("state-1");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toBe(challenge);
    expect(url.searchParams.get("nonce")).toBe(oidcNonceFor(VERIFIER));
    expect(url.searchParams.get("nonce")).not.toBe(challenge);
  });

  test("LinkedIn: OIDC scopes and no PKCE (its discovery advertises none)", () => {
    const url = new URL(buildDirectAuthorizeUrl("linkedin", CONFIG, flow));
    expect(url.origin + url.pathname).toBe("https://www.linkedin.com/oauth/v2/authorization");
    expect(url.searchParams.get("scope")).toBe("openid profile email");
    expect(url.searchParams.get("state")).toBe("state-1");
    expect(url.searchParams.has("code_challenge")).toBe(false);
  });

  test("Facebook: the versioned dialog asking for email and public profile", () => {
    const url = new URL(buildDirectAuthorizeUrl("facebook", CONFIG, flow));
    expect(url.hostname).toBe("www.facebook.com");
    expect(url.pathname).toMatch(/^\/v\d+\.\d+\/dialog\/oauth$/);
    expect(url.searchParams.get("scope")).toBe("email,public_profile");
    expect(url.searchParams.get("state")).toBe("state-1");
  });
});

describe("Google exchange", () => {
  test("posts the code with the PKCE verifier and returns the verified profile", async () => {
    const idToken = await signer.sign(googleClaims());
    const { calls, doFetch } = upstream({ token: () => Response.json({ id_token: idToken, access_token: "at" }) });
    const profile = await exchange("google", doFetch);
    expect(profile).toEqual({
      sub: "google-sub-1",
      email: "Ada@Example.com",
      emailVerified: true,
      name: "Ada Lovelace",
      givenName: undefined,
    });
    expect(calls[0]?.url).toBe("https://oauth2.googleapis.com/token");
    const sent = new URLSearchParams(String(calls[0]?.init?.body));
    expect(sent.get("code")).toBe("auth-code");
    expect(sent.get("code_verifier")).toBe(VERIFIER);
    expect(sent.get("redirect_uri")).toBe(REDIRECT);
    expect(sent.get("client_secret")).toBe(CONFIG.clientSecret);
  });

  test("email_verified false stays false", async () => {
    const idToken = await signer.sign(googleClaims({ email_verified: false }));
    const { doFetch } = upstream({ token: () => Response.json({ id_token: idToken }) });
    expect((await exchange("google", doFetch))?.emailVerified).toBe(false);
  });

  test("refuses a token for another client, another flow's nonce, or a forged signature", async () => {
    const other = await createOidcTestSigner(signer.kid);
    for (const idToken of [
      await signer.sign(googleClaims({ aud: "someone-else" })),
      await signer.sign(googleClaims({ nonce: oidcNonceFor("another-flow") })),
      await other.sign(googleClaims()),
    ]) {
      const { doFetch } = upstream({ token: () => Response.json({ id_token: idToken }) });
      expect(await exchange("google", doFetch)).toBeNull();
    }
  });

  test("refuses a failed or malformed token response", async () => {
    for (const token of [
      () => new Response("invalid_grant", { status: 400 }),
      () => Response.json({ access_token: "at" }),
      () => new Response("not json", { status: 200 }),
    ]) {
      expect(await exchange("google", upstream({ token }).doFetch)).toBeNull();
    }
  });
});

describe("LinkedIn exchange", () => {
  test("posts the code without a PKCE verifier and maps the string email_verified claim", async () => {
    const idToken = await signer.sign(linkedinClaims());
    const { calls, doFetch } = upstream({ token: () => Response.json({ id_token: idToken, access_token: "at" }) });
    const profile = await exchange("linkedin", doFetch);
    expect(profile).toMatchObject({
      sub: "li-pairwise-1",
      email: "ada@example.com",
      emailVerified: true,
      givenName: "Ada",
    });
    expect(calls[0]?.url).toBe("https://www.linkedin.com/oauth/v2/accessToken");
    expect(new URLSearchParams(String(calls[0]?.init?.body)).has("code_verifier")).toBe(false);
  });

  test("an absent or non-true email_verified is unverified; a Google-issued token is refused", async () => {
    const unverified = await signer.sign(linkedinClaims({ email_verified: undefined }));
    expect(
      (await exchange("linkedin", upstream({ token: () => Response.json({ id_token: unverified }) }).doFetch))
        ?.emailVerified,
    ).toBe(false);
    const wrongIssuer = await signer.sign(linkedinClaims({ iss: "https://accounts.google.com" }));
    expect(
      await exchange("linkedin", upstream({ token: () => Response.json({ id_token: wrongIssuer }) }).doFetch),
    ).toBeNull();
  });
});

describe("Facebook exchange", () => {
  test("reads /me with appsecret_proof and the token in the header; the Graph email is never proof", async () => {
    const { calls, doFetch } = upstream({
      token: () => Response.json({ access_token: "fb-token", token_type: "bearer" }),
      me: () => Response.json({ id: "10234", name: "Ada Lovelace", first_name: "Ada", email: "ada@example.com" }),
    });
    const profile = await exchange("facebook", doFetch);
    expect(profile).toEqual({
      sub: "10234",
      email: "ada@example.com",
      emailVerified: false,
      name: "Ada Lovelace",
      givenName: "Ada",
    });
    const meUrl = new URL(calls[1]?.url ?? "");
    expect(meUrl.searchParams.get("appsecret_proof")).toBe(facebookAppSecretProof("fb-token", CONFIG.clientSecret));
    expect(meUrl.searchParams.has("access_token")).toBe(false);
    expect(new Headers(calls[1]?.init?.headers).get("authorization")).toBe("Bearer fb-token");
  });

  test("carries no email when Graph omits it, and refuses a non-numeric id or a failed read", async () => {
    const token = () => Response.json({ access_token: "fb-token" });
    expect(
      (
        await exchange(
          "facebook",
          upstream({ token, me: () => Response.json({ id: "10234", name: "No Email" }) }).doFetch,
        )
      )?.email,
    ).toBeUndefined();
    expect(await exchange("facebook", upstream({ token, me: () => Response.json({ id: "abc" }) }).doFetch)).toBeNull();
    expect(
      await exchange("facebook", upstream({ token, me: () => new Response(null, { status: 400 }) }).doFetch),
    ).toBeNull();
    expect(await exchange("facebook", upstream({ token: () => Response.json({}) }).doFetch)).toBeNull();
  });
});
