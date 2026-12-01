import { describe, expect, spyOn, test } from "bun:test";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  accessExpiresAt,
  exchangeCustomMcpCode,
  prepareCustomMcpOAuthRegistration,
  projectCustomMcpUserOAuth,
  refreshCustomMcpToken,
  revokeCustomMcpGrant,
  startCustomMcpAuthorization,
  UNSUPPORTED,
  validateOAuthCallbackIssuer,
} from "../custom-mcp-oauth.ts";

const resource = "https://api.example.com/v1/mcp";
const metadata = {
  issuer: "https://auth.example.com",
  authorization_endpoint: "https://auth.example.com/authorize",
  token_endpoint: "https://auth.example.com/token",
  registration_endpoint: "https://auth.example.com/register",
  revocation_endpoint: "https://auth.example.com/revoke",
  code_challenge_methods_supported: ["S256"],
  token_endpoint_auth_methods_supported: ["none"],
  response_types_supported: ["code"],
  grant_types_supported: ["authorization_code", "refresh_token"],
};
const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
const config = { publicAppUrl: "https://studio.example", appsConnectOrigin: "https://connect.example" };

/**
 * A resource server plus authorization server answered by Host: the protected
 * resource metadata, the AS metadata, and a public-client registration. Tests
 * override any of the three to drive discovery into each refusal.
 */
function provider(
  overrides: {
    prm?: Record<string, unknown>;
    metadata?: Record<string, unknown> | null;
    register?: Record<string, unknown>;
  } = {},
  resourceHost = "api.example.com",
) {
  const requests: Array<{ host: string | null; path: string; body: string }> = [];
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    const host = new Headers(init?.headers).get("host");
    requests.push({ host, path: url.pathname, body: String(init?.body ?? "") });
    if (host === resourceHost) {
      return Response.json({ resource, authorization_servers: [metadata.issuer], ...overrides.prm });
    }
    if (url.pathname === "/register") {
      return Response.json(
        {
          client_id: "studio-client",
          redirect_uris: ["https://connect.example/api/apps/connections/callback"],
          token_endpoint_auth_method: "none",
          ...overrides.register,
        },
        { status: 201 },
      );
    }
    return Response.json({
      ...metadata,
      ...(overrides.metadata === null ? { issuer: undefined } : overrides.metadata),
    });
  };
  return { requests, network: { lookup: lookup as never, fetch } };
}

const prepare = (overrides: Parameters<typeof provider>[0] = {}, endpoint = resource) =>
  prepareCustomMcpOAuthRegistration(endpoint, provider(overrides).network, config);

describe("custom MCP OAuth discovery", () => {
  test("uses the metadata URL the server's sign-in challenge named when the well-known locations are absent", async () => {
    const advertised = "https://api.example.com/meta/protected-resource";
    const base = provider();
    const requested: string[] = [];
    const fetch: FetchLike = async (input, init) => {
      const url = new URL(input);
      if (new Headers(init?.headers).get("host") === "api.example.com") {
        requested.push(url.pathname);
        // Only the advertised location answers; every well-known guess is a 404.
        if (url.pathname !== "/meta/protected-resource") return new Response(null, { status: 404 });
      }
      return base.network.fetch(input, init);
    };
    const network = { lookup: lookup as never, fetch };
    const prepared = await prepareCustomMcpOAuthRegistration(resource, network, config, undefined, advertised);
    expect(prepared.clientId).toBe("studio-client");
    expect(requested[0]).toBe("/meta/protected-resource");
    // Without the challenge's URL the same server is not discoverable.
    await expect(prepareCustomMcpOAuthRegistration(resource, network, config)).rejects.toThrow(UNSUPPORTED);
  });

  test("rejects resource and issuer mismatches", async () => {
    await expect(prepare({ prm: { resource: "https://other.example/mcp" } })).rejects.toThrow(UNSUPPORTED);
    await expect(prepare({ prm: { authorization_servers: ["https://other-auth.example.com"] } })).rejects.toThrow(
      UNSUPPORTED,
    );
  });

  test("requires S256, registration, public clients, and https same-origin endpoints", async () => {
    await expect(prepare({ metadata: { code_challenge_methods_supported: [] } })).rejects.toThrow(UNSUPPORTED);
    await expect(prepare({ metadata: { registration_endpoint: undefined } })).rejects.toThrow(UNSUPPORTED);
    await expect(
      prepare({ metadata: { token_endpoint_auth_methods_supported: ["client_secret_basic"] } }),
    ).rejects.toThrow(UNSUPPORTED);
    await expect(prepare({ metadata: { token_endpoint: "http://auth.example.com/token" } })).rejects.toThrow(
      UNSUPPORTED,
    );
    for (const field of [
      "authorization_endpoint",
      "token_endpoint",
      "registration_endpoint",
      "revocation_endpoint",
    ] as const) {
      await expect(prepare({ metadata: { [field]: `https://evil.example/${field}` } })).rejects.toThrow(UNSUPPORTED);
    }
  });

  test("the issuer is the identifier the resource named, byte for byte (RFC 8414 §3.3), and is stored as served", async () => {
    // A trailing slash is part of the identifier: the metadata and the resource agree, so it passes…
    const slashed = await prepare({
      prm: { authorization_servers: ["https://auth.example.com/"] },
      metadata: { issuer: "https://auth.example.com/" },
    });
    expect(slashed.metadata.issuer).toBe("https://auth.example.com/");
    // …and the callback's `iss` must then be that same string.
    expect(() => validateOAuthCallbackIssuer("https://auth.example.com/", slashed.metadata.issuer)).not.toThrow();
    expect(() => validateOAuthCallbackIssuer("https://auth.example.com", slashed.metadata.issuer)).toThrow(UNSUPPORTED);
    // The resource naming `https://x` while the server says `https://x/` is two different identifiers.
    await expect(
      prepare({
        prm: { authorization_servers: ["https://auth.example.com"] },
        metadata: { issuer: "https://auth.example.com/" },
      }),
    ).rejects.toThrow(UNSUPPORTED);
    await expect(prepare({ metadata: { issuer: "https://auth.example.com?x=1" } })).rejects.toThrow(UNSUPPORTED);
  });

  test("accepts hosted-app-shaped metadata and registers the fixed Studio identity at the config-derived redirect", async () => {
    const issuer = "https://account.acme.example";
    const acme = provider(
      {
        prm: { resource: "https://api.acme.example/v1/mcp", authorization_servers: [issuer] },
        metadata: {
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          registration_endpoint: `${issuer}/register`,
          revocation_endpoint: `${issuer}/revoke`,
        },
      },
      "api.acme.example",
    );
    const prepared = await prepareCustomMcpOAuthRegistration("https://api.acme.example/v1/mcp", acme.network, config);
    expect(prepared.metadata.issuer).toBe(issuer);
    expect(prepared.clientId).toBe("studio-client");
    expect(prepared.redirectUri).toBe("https://connect.example/api/apps/connections/callback");
    const registration = acme.requests.find((request) => request.path === "/register")!;
    expect(JSON.parse(registration.body)).toMatchObject({
      client_name: "Awesomic Studio",
      client_uri: "https://studio.example",
      redirect_uris: ["https://connect.example/api/apps/connections/callback"],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    });
    // Every call went through the pinned fetch: the Host names the site, the socket the pinned address.
    expect(acme.requests.every((request) => request.host !== null)).toBe(true);
  });

  test("rejects a DCR response carrying a client secret", async () => {
    await expect(prepare({ register: { client_secret: "not-allowed" } })).rejects.toThrow(UNSUPPORTED);
  });

  test("refuses a mismatched callback iss even without RFC 9207 metadata", () => {
    expect(() => validateOAuthCallbackIssuer("https://evil.example", metadata.issuer)).toThrow(UNSUPPORTED);
    expect(() => validateOAuthCallbackIssuer(undefined, metadata.issuer)).not.toThrow();
  });

  test("enforces one overall discovery deadline", async () => {
    const fetch: FetchLike = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
    await expect(
      prepareCustomMcpOAuthRegistration(resource, { lookup: lookup as never, fetch }, config, 10),
    ).rejects.toThrow("timed out");
  });
});

describe("custom MCP OAuth SDK operations", () => {
  test("authorize URL contains S256, resource, and state", async () => {
    const started = await startCustomMcpAuthorization(
      { ...metadata, resource },
      "client",
      "https://studio.example/callback",
      "state",
    );
    const url = started.authorizationUrl;
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toBeTruthy();
    expect(url.searchParams.get("resource")).toBe(resource);
    expect(url.searchParams.get("state")).toBe("state");
  });

  test("exchange, refresh, and revoke use the injected pinned fetch", async () => {
    const bodies: string[] = [];
    const fetch: FetchLike = async (_input, init) => {
      bodies.push(String(init?.body ?? ""));
      return Response.json({ access_token: "access", token_type: "bearer", refresh_token: "refresh" });
    };
    const network = { lookup: lookup as never, fetch };
    await exchangeCustomMcpCode(
      { ...metadata, resource },
      "client",
      "https://studio.example/callback",
      "code",
      "verifier",
      network,
    );
    await refreshCustomMcpToken({ ...metadata, resource }, "client", "refresh", network);
    await revokeCustomMcpGrant(
      {
        id: "grant",
        installation_id: "installation",
        user_id: "user",
        access_ciphertext: "enc:access",
        refresh_ciphertext: "enc:refresh",
        revocation_endpoint: metadata.revocation_endpoint,
        client_id: "client",
        issuer: metadata.issuer,
        token_endpoint: metadata.token_endpoint,
        resource,
      },
      network,
      (ciphertext) => ciphertext.replace("enc:", ""),
    );
    expect(bodies.some((body) => body.includes("grant_type=authorization_code"))).toBe(true);
    expect(bodies.some((body) => body.includes("grant_type=refresh_token"))).toBe(true);
    expect(bodies.some((body) => body.includes("token=refresh"))).toBe(true);
    expect(bodies.some((body) => body.includes("token=access"))).toBe(true);
  });

  test("revoke never throws, and skips a provider without a revocation endpoint", async () => {
    const grant = {
      id: "grant",
      installation_id: "installation",
      user_id: "user",
      access_ciphertext: "enc:access",
      refresh_ciphertext: null,
      revocation_endpoint: metadata.revocation_endpoint,
      client_id: "client",
      issuer: metadata.issuer,
      token_endpoint: metadata.token_endpoint,
      resource,
    };
    const offline = {
      lookup: lookup as never,
      fetch: async () => {
        throw new Error("offline");
      },
    };
    await expect(revokeCustomMcpGrant(grant, offline, (c) => c)).resolves.toBeUndefined();
    let calls = 0;
    await revokeCustomMcpGrant(
      { ...grant, revocation_endpoint: null },
      {
        lookup: lookup as never,
        fetch: async () => {
          calls++;
          return new Response(null);
        },
      },
      (c) => c,
    );
    expect(calls).toBe(0);
  });

  test("a revocation the provider answers with an error status is reported, not taken as done", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await revokeCustomMcpGrant(
        {
          id: "grant",
          installation_id: "installation",
          user_id: "user",
          access_ciphertext: "enc:access",
          refresh_ciphertext: null,
          revocation_endpoint: metadata.revocation_endpoint,
          client_id: "client",
          issuer: metadata.issuer,
          token_endpoint: metadata.token_endpoint,
          resource,
        },
        { lookup: lookup as never, fetch: (async () => new Response(null, { status: 503 })) as never },
        (c) => c,
      );
      expect(warn).toHaveBeenCalledWith(
        "custom MCP grant token could not be revoked at its provider",
        expect.objectContaining({ token: "access", error: "revocation endpoint answered 503" }),
      );
    } finally {
      warn.mockRestore();
    }
  });
});

test("projects signed-in, unavailable, and absent OAuth state", () => {
  expect(
    projectCustomMcpUserOAuth({ oauth_issuer: metadata.issuer, oauth_resource: resource, oauth_signed_in: true }),
  ).toEqual({ issuer_host: "auth.example.com", resource_host: "api.example.com", state: "signed_in" });
  expect(
    projectCustomMcpUserOAuth({ oauth_issuer: metadata.issuer, oauth_resource: resource, oauth_unavailable: true }),
  ).toEqual({ issuer_host: "auth.example.com", resource_host: "api.example.com", state: "unavailable" });
  expect(projectCustomMcpUserOAuth({})).toBeNull();
});

test("a grant the turn can no longer use reads as needing sign-in, not signed in", () => {
  const row = { oauth_issuer: metadata.issuer, oauth_resource: resource, oauth_signed_in: true };
  const expired = new Date(Date.now() - 1_000).toISOString();
  const state = (extra: Record<string, unknown>) => projectCustomMcpUserOAuth({ ...row, ...extra })?.state;
  // Expired, and no refresh token to renew it: the turn-start reader skips it, so Sign in is offered again.
  expect(state({ oauth_access_expires_at: expired, oauth_refreshable: false })).toBe("needs_sign_in");
  // About to expire counts the same way the reader counts it.
  const dying = new Date(Date.now() + 30_000).toISOString();
  expect(state({ oauth_access_expires_at: dying, oauth_refreshable: false })).toBe("needs_sign_in");
  // Renewable, or never expiring, or still fresh: still signed in.
  expect(state({ oauth_access_expires_at: expired, oauth_refreshable: true })).toBe("signed_in");
  expect(state({ oauth_access_expires_at: null, oauth_refreshable: false })).toBe("signed_in");
  const fresh = new Date(Date.now() + 3_600_000).toISOString();
  expect(state({ oauth_access_expires_at: fresh, oauth_refreshable: false })).toBe("signed_in");
});

describe("custom MCP grant revocation isolation", () => {
  test("a refresh-token revoke the provider drops does not skip the access token, and the call still settles", async () => {
    const bodies: string[] = [];
    let call = 0;
    const network = {
      lookup: lookup as never,
      fetch: (async (_input: unknown, init?: RequestInit) => {
        call += 1;
        if (call === 1) throw new Error("provider dropped the connection");
        bodies.push(String(init?.body ?? ""));
        return new Response(null, { status: 200 });
      }) as never,
    };
    await expect(
      revokeCustomMcpGrant(
        {
          id: "grant",
          installation_id: "installation",
          user_id: "user",
          access_ciphertext: "enc:access",
          refresh_ciphertext: "enc:refresh",
          revocation_endpoint: metadata.revocation_endpoint,
          client_id: "client",
          issuer: metadata.issuer,
          token_endpoint: metadata.token_endpoint,
          resource,
        },
        network,
        (ciphertext) => ciphertext.replace("enc:", ""),
      ),
    ).resolves.toBeUndefined();
    // Two attempts were made: the failed refresh-token one, then the access token.
    expect(call).toBe(2);
    expect(bodies).toEqual(["token=access&client_id=client"]);
  });
});

describe("accessExpiresAt", () => {
  test("a numeric lifetime, zero included, becomes an expiry; anything else means no lifetime was given", () => {
    const now = 1_700_000_000_000;
    expect(accessExpiresAt(3600, now)?.getTime()).toBe(now + 3_600_000);
    expect(accessExpiresAt(0, now)?.getTime()).toBe(now);
    expect(accessExpiresAt(undefined, now)).toBeNull();
    expect(accessExpiresAt(null, now)).toBeNull();
    expect(accessExpiresAt("3600", now)).toBeNull();
    expect(accessExpiresAt(Number.NaN, now)).toBeNull();
    expect(accessExpiresAt(Number.POSITIVE_INFINITY, now)).toBeNull();
  });
});
