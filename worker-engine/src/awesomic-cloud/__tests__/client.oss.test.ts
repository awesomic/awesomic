import { describe, expect, test } from "bun:test";
import { generatePkcePair } from "@/auth/oauth/oauth-core.ts";
import { authorizationMetadata, pkceS256 } from "@/connect/oauth/contracts.ts";
import {
  awesomicCloudStubFetch,
  STUB_INSTANCE_ID,
  STUB_USER_TOKEN,
  stubRegisterResponse,
} from "@/shared/__tests__/awesomic-cloud-stub.ts";
import {
  AWESOMIC_CLOUD_ERROR_STATUS,
  AWESOMIC_INSTANCE_HEADER,
  parseAwesomicHeartbeatRequest,
  parseAwesomicRegisterRequest,
} from "@/shared/awesomic-cloud-wire.ts";
import {
  AwesomicCallError,
  awesomicCallbackUrl,
  buildAwesomicAuthorizeUrl,
  exchangeAwesomicCode,
  ownUrlCanReceiveConnect,
  refreshAwesomicTokens,
  registerAwesomicInstance,
  registerAwesomicOAuthClient,
  runAwesomicPreflight,
  sendAwesomicHeartbeat,
} from "../client.ts";

const AWESOMIC = "https://awesomic.example.test";
const OWN = "https://studio.team.example.test";
/** The document Awesomic's own Connect server serves, so pre-flight and server cannot drift apart. */
const METADATA = authorizationMetadata(AWESOMIC);

/** Awesomic's OAuth server in front of AC0's stub; records every request. */
function fakeAwesomic(overrides: { metadata?: () => Response; token?: () => Response } = {}) {
  const seen: Request[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    seen.push(request.clone());
    const { pathname } = new URL(request.url);
    if (pathname === "/.well-known/oauth-authorization-server")
      return overrides.metadata?.() ?? Response.json(METADATA);
    if (pathname === "/api/connect/oauth/register") return Response.json({ client_id: "dcr_1" }, { status: 201 });
    if (pathname === "/api/connect/oauth/token")
      return (
        overrides.token?.() ??
        Response.json({
          access_token: STUB_USER_TOKEN,
          refresh_token: "cr_next",
          expires_in: 3600,
          scope: "instance content:read",
        })
      );
    return awesomicCloudStubFetch(request);
  }) as typeof fetch;
  return { seen, target: { awesomicUrl: AWESOMIC, instanceId: STUB_INSTANCE_ID, fetchImpl } };
}

describe("Connect pre-flight", () => {
  test.each([
    ["http://nas.local:8100", false],
    ["http://192.168.1.5", false],
    ["https://192.168.1.5", false],
    ["http://localhost:8100", true],
    ["https://studio.team.example.test", true],
  ])("own PUBLIC_APP_URL %s can receive the Connect redirect: %p", (url, accepted) => {
    expect(ownUrlCanReceiveConnect(url)).toBe(accepted);
  });

  test("an own URL Awesomic would refuse fails before any network call", async () => {
    const { seen, target } = fakeAwesomic();
    expect(await runAwesomicPreflight(target, "http://nas.local:8100")).toEqual({ ok: false, reason: "own_url" });
    expect(seen).toHaveLength(0);
  });

  test.each([
    ["network or TLS error", () => Promise.reject(new TypeError("fetch failed"))],
    ["404", () => Response.json({}, { status: 404 })],
    ["503", () => Response.json({}, { status: 503 })],
    ["a body that is not metadata", () => new Response("<html>")],
    ["metadata without the Connect scopes", () => Response.json({ ...METADATA, scopes_supported: ["read"] })],
  ])("Awesomic unreachable: %s", async (_name, metadata) => {
    const { target } = fakeAwesomic({ metadata: metadata as () => Response });
    expect(await runAwesomicPreflight(target, OWN)).toEqual({ ok: false, reason: "unreachable" });
  });

  test("passes and sends the instance header", async () => {
    const { seen, target } = fakeAwesomic();
    expect(await runAwesomicPreflight(target, OWN)).toEqual({ ok: true });
    expect(seen[0]?.headers.get(AWESOMIC_INSTANCE_HEADER)).toBe(STUB_INSTANCE_ID);
  });
});

describe("Connect OAuth calls", () => {
  test("registers a public client whose only redirect is this Studio's callback", async () => {
    const { seen, target } = fakeAwesomic();
    expect(await registerAwesomicOAuthClient(target, OWN)).toBe("dcr_1");
    expect(await seen[0]?.json()).toMatchObject({ redirect_uris: [`${OWN}/api/awesomic/connect/callback`] });
  });

  test("the authorize URL asks for exactly `instance content:read` with PKCE S256", () => {
    const { verifier, challenge } = generatePkcePair();
    const url = new URL(
      buildAwesomicAuthorizeUrl({
        awesomicUrl: AWESOMIC,
        clientId: "dcr_1",
        publicAppUrl: OWN,
        state: "s",
        codeChallenge: challenge,
      }),
    );
    expect(url.origin + url.pathname).toBe(`${AWESOMIC}/oauth/authorize`);
    expect(url.searchParams.get("scope")).toBe("instance content:read");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(pkceS256(verifier, url.searchParams.get("code_challenge") ?? "")).toBe(true);
    expect(url.searchParams.get("redirect_uri")).toBe(awesomicCallbackUrl(OWN));
  });

  test("the code exchange sends the verifier and the instance header", async () => {
    const { seen, target } = fakeAwesomic();
    const tokens = await exchangeAwesomicCode(target, {
      clientId: "dcr_1",
      code: "c",
      codeVerifier: "v",
      publicAppUrl: OWN,
    });
    expect(tokens).toEqual({ accessToken: STUB_USER_TOKEN, refreshToken: "cr_next", expiresInSeconds: 3600 });
    const form = new URLSearchParams(await seen[0]?.text());
    expect(form.get("code_verifier")).toBe("v");
    expect(seen[0]?.headers.get(AWESOMIC_INSTANCE_HEADER)).toBe(STUB_INSTANCE_ID);
  });

  test("a grant without both scopes is refused", async () => {
    const { target } = fakeAwesomic({
      token: () => Response.json({ access_token: "a", refresh_token: "r", expires_in: 3600, scope: "instance" }),
    });
    await expect(refreshAwesomicTokens(target, { clientId: "dcr_1", refreshToken: "r" })).rejects.toMatchObject({
      kind: "rejected",
    });
  });

  test("a revoked refresh token reads as unauthorized and never echoes the token", async () => {
    const { target } = fakeAwesomic({ token: () => Response.json({ error: "invalid_grant" }, { status: 400 }) });
    const error = await refreshAwesomicTokens(target, { clientId: "dcr_1", refreshToken: "cr_secret" }).catch((e) => e);
    expect(error).toBeInstanceOf(AwesomicCallError);
    expect(error.kind).toBe("unauthorized");
    expect(String(error.message)).not.toContain("cr_secret");
  });
});

describe("register and heartbeat against AC0's stub", () => {
  test("register sends the wire body and reads the stub's answer", async () => {
    const { seen, target } = fakeAwesomic();
    const answer = await registerAwesomicInstance(target, STUB_USER_TOKEN, { origin: OWN, version: "1.2.3" });
    expect(answer).toEqual(stubRegisterResponse);
    expect(parseAwesomicRegisterRequest(await seen[0]?.json())).toEqual({ origin: OWN, version: "1.2.3" });
  });

  test("heartbeat carries the version and counts only", async () => {
    const { seen, target } = fakeAwesomic();
    await sendAwesomicHeartbeat(target, STUB_USER_TOKEN, { version: "1.2.3", active_users: 2, turns_7d: 40 });
    const body = await seen[0]?.json();
    expect(Object.keys(body).sort()).toEqual(["active_users", "turns_7d", "version"]);
    expect(parseAwesomicHeartbeatRequest(body)).not.toBeNull();
    expect(seen[0]?.headers.get(AWESOMIC_INSTANCE_HEADER)).toBe(STUB_INSTANCE_ID);
  });

  test("a token Awesomic no longer accepts is unauthorized", async () => {
    const { target } = fakeAwesomic();
    const error = await sendAwesomicHeartbeat(target, "wrong", { version: "1", active_users: 0, turns_7d: 0 }).catch(
      (e) => e,
    );
    expect(error).toMatchObject({ kind: "unauthorized", status: AWESOMIC_CLOUD_ERROR_STATUS.TOKEN_INVALID });
  });
});
