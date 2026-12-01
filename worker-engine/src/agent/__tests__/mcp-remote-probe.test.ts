import { describe, expect, test } from "bun:test";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  createPinnedRemoteMcpFetch,
  probeRemoteMcpEndpoint,
  REMOTE_MCP_PROBE_FAILURE_MESSAGES,
  type RemoteMcpProbeError,
  type RemoteMcpProbeFailure,
} from "../mcp-remote-probe.ts";

const ENDPOINT = "https://mcp.example.com/mcp";
const publicLookup = (async () => [{ address: "93.184.216.34", family: 4 }]) as never;

async function probeFailure(
  deps: { fetch?: FetchLike; lookup?: never },
  timeoutMs = 1_000,
): Promise<RemoteMcpProbeError> {
  try {
    await probeRemoteMcpEndpoint(ENDPOINT, {}, timeoutMs, { lookup: publicLookup, ...deps });
  } catch (err) {
    return err as RemoteMcpProbeError;
  }
  throw new Error("probe unexpectedly succeeded");
}

function expectFailure(err: RemoteMcpProbeError, failure: RemoteMcpProbeFailure) {
  expect({ failure: err.failure, message: err.message }).toEqual({
    failure,
    message: REMOTE_MCP_PROBE_FAILURE_MESSAGES[failure],
  });
}

const respond =
  (body: string, init: ResponseInit): FetchLike =>
  async () =>
    new Response(body, init);

describe("probeRemoteMcpEndpoint failure classification", () => {
  test("401 and 403 map to the API-key message", async () => {
    expectFailure(await probeFailure({ fetch: respond("Unauthorized", { status: 401 }) }), "auth_rejected");
    expectFailure(await probeFailure({ fetch: respond("Forbidden", { status: 403 }) }), "auth_rejected");
  });

  test("a 401 that points to OAuth sign-in maps to the sign-in message, not the API-key one", async () => {
    const oauthChallenge = respond('{"error":"invalid_token"}', {
      status: 401,
      headers: {
        "Content-Type": "application/json",
        "WWW-Authenticate":
          'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource", scope="mcp:access"',
      },
    });
    const challenged = await probeFailure({ fetch: oauthChallenge });
    expectFailure(challenged, "sign_in_required");
    // Discovery starts at the metadata URL the challenge named.
    expect((challenged as RemoteMcpProbeError).resourceMetadataUrl).toBe(
      "https://mcp.example.com/.well-known/oauth-protected-resource",
    );
    // Spec-following servers that also take keys (GitHub, Linear) send the same
    // challenge for a wrong key: with a key sent it must stay the API-key message.
    const wrongKeyChallenge = respond('{"error":"invalid_token"}', {
      status: 401,
      headers: {
        "WWW-Authenticate":
          'Bearer error="invalid_token", error_description="Token is not authorized", resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource"',
      },
    });
    let withKey: RemoteMcpProbeError | undefined;
    try {
      await probeRemoteMcpEndpoint(ENDPOINT, { Authorization: "Bearer wrong" }, 1_000, {
        lookup: publicLookup,
        fetch: wrongKeyChallenge,
      });
    } catch (err) {
      withKey = err as RemoteMcpProbeError;
    }
    if (!withKey) throw new Error("probe unexpectedly succeeded");
    expectFailure(withKey, "auth_rejected");
    const plainBearer = respond("Unauthorized", { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="api"' } });
    expectFailure(await probeFailure({ fetch: plainBearer }), "auth_rejected");
  });

  test("HTML 200 and 404 map to not-an-MCP-server", async () => {
    const html = respond("<html>hi</html>", { status: 200, headers: { "Content-Type": "text/html" } });
    expectFailure(await probeFailure({ fetch: html }), "not_mcp");
    expectFailure(await probeFailure({ fetch: respond("Not Found", { status: 404 }) }), "not_mcp");
    const redirect = respond("", { status: 302, headers: { Location: "http://127.0.0.1/" } });
    expectFailure(await probeFailure({ fetch: redirect }), "not_mcp");
    const badInitialize = respond(JSON.stringify({ jsonrpc: "2.0", id: 0, result: { bogus: true } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
    expectFailure(await probeFailure({ fetch: badInitialize }), "not_mcp");
  });

  test("a 5xx maps to the try-again message", async () => {
    expectFailure(await probeFailure({ fetch: respond("Bad Gateway", { status: 502 }) }), "failed");
  });

  test("408 and 429 map to the try-again message", async () => {
    expectFailure(await probeFailure({ fetch: respond("Request Timeout", { status: 408 }) }), "failed");
    expectFailure(await probeFailure({ fetch: respond("Too Many Requests", { status: 429 }) }), "failed");
  });

  test("a JSON-RPC error from the server maps to the try-again message", async () => {
    const rpcError = respond(
      JSON.stringify({ jsonrpc: "2.0", id: 0, error: { code: -32603, message: "internal secret-detail" } }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
    const err = await probeFailure({ fetch: rpcError });
    expectFailure(err, "failed");
    expect(err.message).not.toContain("secret-detail");
  });

  test("an empty DNS answer maps to unreachable", async () => {
    expectFailure(await probeFailure({ lookup: (async () => []) as never }), "unreachable");
  });

  test("DNS failure, refused and timeout map to unreachable", async () => {
    const dnsFailure = (async () => {
      throw Object.assign(new Error("getaddrinfo ENOTFOUND mcp.example.com"), { code: "ENOTFOUND" });
    }) as never;
    expectFailure(await probeFailure({ lookup: dnsFailure }), "unreachable");

    const refused: FetchLike = async () => {
      throw Object.assign(new Error("Unable to connect. Is the computer able to access the url?"), {
        code: "ConnectionRefused",
      });
    };
    expectFailure(await probeFailure({ fetch: refused }), "unreachable");

    const hang: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
    expectFailure(await probeFailure({ fetch: hang }, 50), "unreachable");
  });

  test("private resolution maps to blocked_address", async () => {
    let requests = 0;
    const err = await probeFailure({
      lookup: (async () => [{ address: "10.0.0.7", family: 4 }]) as never,
      fetch: async () => {
        requests += 1;
        return new Response(null, { status: 500 });
      },
    });
    expectFailure(err, "blocked_address");
    expect(requests).toBe(0);
  });

  test("never echoes the transport message", async () => {
    const leaky: FetchLike = async () => {
      throw new Error(`TLS handshake failed for ${ENDPOINT}?token=secret-token at 10.1.2.3`);
    };
    const err = await probeFailure({ fetch: leaky });
    expect(err.message).not.toContain("secret-token");
    expect(err.message).not.toContain("mcp.example.com");
    expect(err.message).not.toContain("TLS");
    const unauthorized = await probeFailure({ fetch: respond("invalid key sk-live-123", { status: 401 }) });
    expect(unauthorized.message).not.toContain("sk-live-123");
  });
});

describe("createPinnedRemoteMcpFetch TLS name", () => {
  // Cloudflare and other shared front doors refuse a handshake that does not
  // name the site, so connecting to the pinned IP must still send the hostname.
  async function tlsOptionsFor(endpoint: string, lookup: never) {
    let seen: Record<string, unknown> | undefined;
    const fetch = (async (_url: URL | string, init?: RequestInit) => {
      seen = (init as { tls?: Record<string, unknown> } | undefined)?.tls;
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    }) as FetchLike;
    const pinned = await createPinnedRemoteMcpFetch(endpoint, AbortSignal.timeout(1_000), { lookup, fetch });
    await pinned(new URL(endpoint), { method: "POST" });
    return seen;
  }

  test("sends the hostname as the TLS server name while connecting to the pinned address", async () => {
    expect(await tlsOptionsFor(ENDPOINT, publicLookup)).toMatchObject({
      serverName: "mcp.example.com",
      rejectUnauthorized: true,
    });
  });

  test("sends no server name for an IP-literal endpoint, IPv6 included", async () => {
    for (const endpoint of ["https://93.184.216.34/mcp", "https://[2606:4700::1]/mcp"]) {
      const tls = await tlsOptionsFor(endpoint, publicLookup);
      expect(tls).toBeDefined();
      expect(tls).not.toHaveProperty("serverName");
    }
  });
});
