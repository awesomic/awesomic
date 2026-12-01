/**
 * `verifyOidcIdToken` and `createJwksKeySource`: a real RS256 key pair signs every token, so each
 * refusal below is the verifier's own decision, not a stub's. A token the login ladder may trust
 * needs a valid signature from a published key plus the issuer, audience, expiry, issued-at and
 * nonce this flow expects.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { createJwksKeySource, type JwksKeySource, verifyOidcIdToken } from "@/auth/oauth/oidc-id-token.ts";
import { createOidcTestSigner, type OidcTestSigner } from "./oidc-test-signer.ts";

const ISSUER = "https://issuer.test";
const AUDIENCE = "studio-client";
const NOW = 1_800_000_000;

let signer: OidcTestSigner;
let otherSigner: OidcTestSigner;
let keys: JwksKeySource;

function jwksFetch(...documents: unknown[]) {
  const calls: string[] = [];
  const doFetch = async (input: string | URL | Request) => {
    calls.push(String(input));
    const body = documents[Math.min(calls.length - 1, documents.length - 1)];
    return body instanceof Response
      ? body
      : new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { calls, doFetch };
}

function claims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { iss: ISSUER, aud: AUDIENCE, sub: "user-1", iat: NOW - 10, exp: NOW + 300, nonce: "n-1", ...overrides };
}

function verify(token: string, policy: { nonce?: string; keys?: JwksKeySource } = {}) {
  return verifyOidcIdToken(token, {
    issuers: [ISSUER],
    audience: AUDIENCE,
    keys: policy.keys ?? keys,
    nowSeconds: NOW,
    ...("nonce" in policy ? { nonce: policy.nonce } : { nonce: "n-1" }),
  });
}

beforeAll(async () => {
  signer = await createOidcTestSigner("kid-main");
  otherSigner = await createOidcTestSigner("kid-main");
  keys = createJwksKeySource("https://issuer.test/jwks", jwksFetch(signer.jwks).doFetch);
});

describe("verifyOidcIdToken", () => {
  test("returns the claims of a token signed by a published key with the expected iss/aud/exp/iat/nonce", async () => {
    const result = await verify(await signer.sign(claims({ email: "a@example.com", email_verified: true })));
    expect(result?.sub).toBe("user-1");
    expect(result?.email).toBe("a@example.com");
  });

  test("refuses a token signed by a different key under the same kid (forged signature)", async () => {
    expect(await verify(await otherSigner.sign(claims()))).toBeNull();
  });

  test("refuses a tampered payload", async () => {
    const [header, , signature] = (await signer.sign(claims())).split(".");
    const forged = Buffer.from(JSON.stringify(claims({ sub: "victim" }))).toString("base64url");
    expect(await verify(`${header}.${forged}.${signature}`)).toBeNull();
  });

  test("refuses alg none and HS256 even when the rest of the token is valid", async () => {
    const [, payload] = (await signer.sign(claims())).split(".");
    const none = Buffer.from(JSON.stringify({ alg: "none", kid: "kid-main" })).toString("base64url");
    expect(await verify(`${none}.${payload}.x`)).toBeNull();
    expect(await verify(await signer.sign(claims(), { alg: "HS256" }))).toBeNull();
  });

  test("refuses the wrong issuer, audience, an expired token and one issued in the future", async () => {
    expect(await verify(await signer.sign(claims({ iss: "https://evil.test" })))).toBeNull();
    expect(await verify(await signer.sign(claims({ aud: "someone-else" })))).toBeNull();
    expect(await verify(await signer.sign(claims({ exp: NOW - 61 })))).toBeNull();
    expect(await verify(await signer.sign(claims({ iat: NOW + 120 })))).toBeNull();
  });

  test("an audience list must include our client, and with several audiences azp must be ours", async () => {
    expect(await verify(await signer.sign(claims({ aud: [AUDIENCE] })))).not.toBeNull();
    expect(await verify(await signer.sign(claims({ aud: [AUDIENCE, "other"] })))).toBeNull();
    expect(await verify(await signer.sign(claims({ aud: [AUDIENCE, "other"], azp: AUDIENCE })))).not.toBeNull();
    expect(await verify(await signer.sign(claims({ aud: ["other"], azp: AUDIENCE })))).toBeNull();
  });

  test("a token whose azp names another client is refused, even when aud names us", async () => {
    expect(await verify(await signer.sign(claims({ azp: "other-client" })))).toBeNull();
    expect(await verify(await signer.sign(claims({ azp: AUDIENCE })))).not.toBeNull();
  });

  test("a flow that sent a nonce needs the same nonce back; a flow without one does not check it", async () => {
    expect(await verify(await signer.sign(claims({ nonce: "replayed" })))).toBeNull();
    expect(await verify(await signer.sign(claims({ nonce: undefined })))).toBeNull();
    expect(await verify(await signer.sign(claims({ nonce: undefined })), { nonce: undefined })).not.toBeNull();
  });

  test("refuses a token without a subject and malformed input", async () => {
    expect(await verify(await signer.sign(claims({ sub: "" })))).toBeNull();
    expect(await verify("not-a-jwt")).toBeNull();
    expect(await verify("a.b.c")).toBeNull();
    expect(await verify("..")).toBeNull();
    const [header, , signature] = (await signer.sign(claims())).split(".");
    expect(await verify(`${header}.${Buffer.from("null").toString("base64url")}.${signature}`)).toBeNull();
  });
});

describe("createJwksKeySource", () => {
  test("fetches once, then serves a known kid from the cache", async () => {
    const { calls, doFetch } = jwksFetch(signer.jwks);
    const source = createJwksKeySource("https://issuer.test/jwks", doFetch);
    expect(await source("kid-main")).not.toBeNull();
    expect(await source("kid-main")).not.toBeNull();
    expect(calls).toHaveLength(1);
  });

  test("refetches for an unknown kid (key rotation), but at most once a minute", async () => {
    const rotated = await createOidcTestSigner("kid-rotated");
    let now = 1_000_000;
    const { calls, doFetch } = jwksFetch(signer.jwks, rotated.jwks);
    const source = createJwksKeySource("https://issuer.test/jwks", doFetch, () => now);
    expect(await source("kid-main")).not.toBeNull();
    now += 61_000;
    expect(await source("kid-rotated")).not.toBeNull();
    expect(calls).toHaveLength(2);
    // A forged kid right after a refresh does not trigger another fetch.
    expect(await source("kid-forged")).toBeNull();
    expect(calls).toHaveLength(2);
  });

  test("concurrent lookups on a cold cache share one fetch and all get the key", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const source = createJwksKeySource("https://issuer.test/jwks", async () => {
      calls += 1;
      await gate;
      return Response.json(signer.jwks);
    });
    const lookups = Promise.all([source("kid-main"), source("kid-main"), source("kid-main")]);
    release();
    const keys = await lookups;
    expect(keys.every((key) => key !== null)).toBe(true);
    expect(calls).toBe(1);
  });

  test("a failed refresh keeps the last good set for a day, then refuses until a fetch succeeds", async () => {
    let now = 1_000_000;
    const answers: Array<() => Response> = [
      () => Response.json(signer.jwks),
      () => new Response("down", { status: 503 }),
    ];
    let calls = 0;
    const source = createJwksKeySource(
      "https://issuer.test/jwks",
      async () => (answers[Math.min(calls++, answers.length - 1)] as () => Response)(),
      () => now,
    );
    expect(await source("kid-main")).not.toBeNull();
    now += 2 * 60 * 60 * 1000; // past the hourly refresh, which now fails
    expect(await source("kid-main")).not.toBeNull();
    expect(calls).toBe(2);
    now += 23 * 60 * 60 * 1000; // the last good set is over a day old
    expect(await source("kid-main")).toBeNull();
  });

  test("a failing or empty key set refuses (null) instead of accepting", async () => {
    const failing = createJwksKeySource(
      "https://issuer.test/jwks",
      jwksFetch(new Response("down", { status: 503 })).doFetch,
    );
    expect(await failing("kid-main")).toBeNull();
    const empty = createJwksKeySource("https://issuer.test/jwks", jwksFetch({ keys: [] }).doFetch);
    expect(await empty("kid-main")).toBeNull();
    const encryptionOnly = createJwksKeySource(
      "https://issuer.test/jwks",
      jwksFetch({ keys: [{ ...signer.jwks.keys[0], use: "enc" }] }).doFetch,
    );
    expect(await encryptionOnly("kid-main")).toBeNull();
  });
});
