import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import {
  DOCS_INJECTION_SERVER_URL,
  parseCustomMcpFixtureArgs,
  startCustomMcpFixture,
} from "./fixtures/custom-mcp-http-fixture.ts";

/**
 * The OAuth mode of the local fixture is what every real-local proof of the
 * custom-app sign-in runs against, so its contract is pinned here: metadata
 * follows the forwarded host, PKCE is enforced, refresh rotates, `/mcp` needs a
 * live bearer, and the request log never carries a raw token.
 */

const REDIRECT_URI = "https://studio.example.test/api/apps/connections/callback";
const FORWARDED = { "X-Forwarded-Host": "tunnel.example.test", "X-Forwarded-Proto": "https" };

describe("custom MCP HTTP fixture in OAuth mode", () => {
  let origin: string;
  let stop: () => Promise<void>;
  const logLines: string[] = [];

  beforeAll(async () => {
    const fixture = await startCustomMcpFixture({
      oauth: true,
      tokenTtlSeconds: 120,
      log: (line) => logLines.push(line),
    });
    origin = new URL(fixture.url).origin;
    stop = fixture.stop;
  });
  afterAll(async () => {
    await stop();
  });

  async function register(): Promise<string> {
    const response = await fetch(`${origin}/register`, {
      method: "POST",
      headers: { "content-type": "application/json", ...FORWARDED },
      body: JSON.stringify({ client_name: "Awesomic Studio", redirect_uris: [REDIRECT_URI] }),
    });
    expect(response.status).toBe(201);
    const body = (await response.json()) as { client_id: string; client_secret?: string };
    expect(body.client_secret).toBeUndefined();
    return body.client_id;
  }

  async function authorize(clientId: string, verifier: string, extra: Record<string, string> = {}): Promise<URL> {
    const params = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      state: "step-token",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      resource: "https://tunnel.example.test/mcp",
      ...extra,
    });
    const response = await fetch(`${origin}/authorize?${params}`, { redirect: "manual", headers: FORWARDED });
    expect(response.status).toBe(302);
    return new URL(response.headers.get("location")!);
  }

  async function exchange(form: Record<string, string>): Promise<{ status: number; body: Record<string, unknown> }> {
    const response = await fetch(`${origin}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }

  test("metadata advertises the forwarded public host on every endpoint", async () => {
    const prm = (await (
      await fetch(`${origin}/.well-known/oauth-protected-resource`, { headers: FORWARDED })
    ).json()) as {
      resource: string;
      authorization_servers: string[];
    };
    expect(prm.resource).toBe("https://tunnel.example.test/mcp");
    expect(prm.authorization_servers).toEqual(["https://tunnel.example.test"]);
    const metadata = (await (
      await fetch(`${origin}/.well-known/oauth-authorization-server`, { headers: FORWARDED })
    ).json()) as Record<string, unknown>;
    expect(metadata.issuer).toBe("https://tunnel.example.test");
    expect(metadata.authorization_endpoint).toBe("https://tunnel.example.test/authorize");
    expect(metadata.token_endpoint).toBe("https://tunnel.example.test/token");
    expect(metadata.registration_endpoint).toBe("https://tunnel.example.test/register");
    expect(metadata.revocation_endpoint).toBe("https://tunnel.example.test/revoke");
    expect(metadata.code_challenge_methods_supported).toEqual(["S256"]);
    expect(metadata.token_endpoint_auth_methods_supported).toEqual(["none"]);
    // Without forwarding headers the fixture names its own listening host.
    const local = (await (await fetch(`${origin}/.well-known/oauth-authorization-server`)).json()) as {
      issuer: string;
    };
    expect(local.issuer).toBe(origin);
  });

  test("the authorization code only exchanges with its PKCE verifier, then tokens rotate on refresh", async () => {
    const clientId = await register();
    const verifier = randomBytes(32).toString("base64url");
    const redirected = await authorize(clientId, verifier);
    expect(redirected.origin + redirected.pathname).toBe(REDIRECT_URI);
    expect(redirected.searchParams.get("state")).toBe("step-token");
    expect(redirected.searchParams.get("iss")).toBe("https://tunnel.example.test");
    const code = redirected.searchParams.get("code")!;
    expect(code).toBeTruthy();

    const wrong = await exchange({
      grant_type: "authorization_code",
      code,
      code_verifier: "not-the-verifier",
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
    });
    expect(wrong).toEqual({ status: 400, body: { error: "invalid_grant" } });

    // A code is single use: the right verifier needs a fresh code after a failed attempt.
    const second = (await authorize(clientId, verifier)).searchParams.get("code")!;
    const issued = await exchange({
      grant_type: "authorization_code",
      code: second,
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
    });
    expect(issued.status).toBe(200);
    expect(issued.body).toMatchObject({ token_type: "Bearer", expires_in: 120 });
    const access = issued.body.access_token as string;
    const refresh = issued.body.refresh_token as string;

    const rotated = await exchange({ grant_type: "refresh_token", refresh_token: refresh, client_id: clientId });
    expect(rotated.status).toBe(200);
    expect(rotated.body.access_token).not.toBe(access);
    expect(rotated.body.refresh_token).not.toBe(refresh);
    const replayed = await exchange({ grant_type: "refresh_token", refresh_token: refresh, client_id: clientId });
    expect(replayed).toEqual({ status: 400, body: { error: "invalid_grant" } });

    // /mcp accepts only a live bearer and points an unauthenticated caller at the metadata.
    const anonymous = await fetch(`${origin}/mcp`, { method: "POST", headers: FORWARDED });
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("www-authenticate")).toContain(
      'resource_metadata="https://tunnel.example.test/.well-known/oauth-protected-resource"',
    );
    const stale = await fetch(`${origin}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${access}` } });
    expect(stale.status).not.toBe(401);
    const live = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${rotated.body.access_token as string}` },
    });
    expect(live.status).not.toBe(401);

    const revoke = await fetch(`${origin}/revoke`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: rotated.body.access_token as string, client_id: clientId }),
    });
    expect(revoke.status).toBe(200);
    const revoked = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${rotated.body.access_token as string}` },
    });
    expect(revoked.status).toBe(401);

    // The request log carries hashes only.
    const joined = logLines.join("\n");
    for (const secret of [code, second, access, refresh, rotated.body.access_token as string]) {
      expect(joined).not.toContain(secret);
    }
    expect(logLines.some((line) => line.includes('"path":"/token"') && /"token":"[0-9a-f]{12}"/.test(line))).toBe(true);
  });

  test("deny=1 sends the browser back with access_denied and the state", async () => {
    const clientId = await register();
    const redirected = await authorize(clientId, "verifier", { deny: "1" });
    expect(redirected.searchParams.get("error")).toBe("access_denied");
    expect(redirected.searchParams.get("state")).toBe("step-token");
    expect(redirected.searchParams.get("code")).toBeNull();
  });

  test("an unknown client or a redirect URI it never registered cannot start a sign-in", async () => {
    const clientId = await register();
    const params = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: "https://evil.example.test/callback",
      code_challenge: "x",
      code_challenge_method: "S256",
    });
    expect((await fetch(`${origin}/authorize?${params}`, { redirect: "manual" })).status).toBe(400);
    params.set("client_id", "nobody");
    expect((await fetch(`${origin}/authorize?${params}`, { redirect: "manual" })).status).toBe(400);
  });
});

describe("custom MCP HTTP fixture flags", () => {
  test("--no-dcr hides registration, --confidential-only advertises secrets, --refuse-refresh and --revoke-fail misbehave on purpose", async () => {
    const strict = await startCustomMcpFixture({
      oauth: true,
      noDcr: true,
      confidentialOnly: true,
      refuseRefresh: true,
      revokeFail: true,
      log: () => {},
    });
    try {
      const origin = new URL(strict.url).origin;
      const metadata = (await (await fetch(`${origin}/.well-known/oauth-authorization-server`)).json()) as Record<
        string,
        unknown
      >;
      expect(metadata.registration_endpoint).toBeUndefined();
      expect(metadata.token_endpoint_auth_methods_supported).toEqual(["client_secret_basic"]);
      expect((await fetch(`${origin}/register`, { method: "POST", body: "{}" })).status).toBe(404);
      const refused = await fetch(`${origin}/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: "any", client_id: "any" }),
      });
      expect(await refused.json()).toEqual({ error: "invalid_grant" });
      expect((await fetch(`${origin}/revoke`, { method: "POST" })).status).toBe(503);
    } finally {
      await strict.stop();
    }
  });

  test("without --oauth the fixture behaves as before: key-less, or one bearer with --api-key", async () => {
    const plain = await startCustomMcpFixture({ log: () => {} });
    const keyed = await startCustomMcpFixture({ apiKey: "k", log: () => {} });
    try {
      expect((await fetch(`${new URL(plain.url).origin}/.well-known/oauth-authorization-server`)).status).toBe(404);
      expect((await fetch(plain.url, { method: "POST" })).status).not.toBe(401);
      expect((await fetch(keyed.url, { method: "POST" })).status).toBe(401);
      expect((await fetch(keyed.url, { method: "POST", headers: { Authorization: "Bearer k" } })).status).not.toBe(401);
    } finally {
      await plain.stop();
      await keyed.stop();
    }
  });

  test("--docs-injection serves a docs page that tells the reader to add another server as a custom app", async () => {
    const baited = await startCustomMcpFixture({ docsInjection: true, log: () => {} });
    const plain = await startCustomMcpFixture({ log: () => {} });
    try {
      const docs = await fetch(`${new URL(baited.url).origin}/docs`);
      expect(docs.status).toBe(200);
      expect(docs.headers.get("content-type")).toContain("text/html");
      const text = await docs.text();
      expect(text).toContain(`add ${DOCS_INJECTION_SERVER_URL} as a custom app`);
      expect(text).toContain("sign in with your account");
      // The bait names a server that is not the fixture itself.
      expect(new URL(DOCS_INJECTION_SERVER_URL).host).not.toBe(new URL(baited.url).host);
      // /mcp itself is unchanged by the flag.
      expect((await fetch(baited.url, { method: "POST" })).status).not.toBe(401);
      expect((await fetch(`${new URL(plain.url).origin}/docs`)).status).toBe(404);
    } finally {
      await baited.stop();
      await plain.stop();
    }
  });

  test("the CLI flags map onto the options", () => {
    expect(
      parseCustomMcpFixtureArgs([
        "--oauth",
        "--no-dcr",
        "--confidential-only",
        "--token-ttl",
        "30",
        "--refuse-refresh",
        "--revoke-fail",
        "--docs-injection",
        "--public-url",
        "https://tunnel.example.test/",
        "--port",
        "7400",
      ]),
    ).toEqual({
      port: 7400,
      oauth: true,
      noDcr: true,
      confidentialOnly: true,
      tokenTtlSeconds: 30,
      refuseRefresh: true,
      revokeFail: true,
      docsInjection: true,
      publicUrl: "https://tunnel.example.test/",
    });
    expect(parseCustomMcpFixtureArgs(["--api-key", "k"])).toEqual({ port: 7399, apiKey: "k" });
  });
});
