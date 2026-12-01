import { describe, expect, test } from "bun:test";
import {
  authorizationMetadata,
  INSTANCE_OAUTH_SCOPES,
  metadata,
  OAuthRequestError,
  parseRedirectUri,
  parseRequestedScopes,
  pkceS256,
  redirectMatches,
  redirectSetKey,
  requireInstanceGrantOwner,
} from "./contracts.ts";

describe("connect OAuth contracts", () => {
  test("uses canonical discovery shapes", () => {
    expect(metadata("https://studio.example")).toEqual({
      resource: "https://studio.example/mcp",
      authorization_servers: ["https://studio.example"],
      scopes_supported: ["read", "chat"],
      bearer_methods_supported: ["header"],
    });
    expect(authorizationMetadata("https://studio.example")).toEqual({
      issuer: "https://studio.example",
      authorization_endpoint: "https://studio.example/oauth/authorize",
      token_endpoint: "https://studio.example/api/connect/oauth/token",
      registration_endpoint: "https://studio.example/api/connect/oauth/register",
      revocation_endpoint: "https://studio.example/api/connect/oauth/revoke",
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      authorization_response_iss_parameter_supported: true,
      scopes_supported: ["read", "chat", "instance", "content:read"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    });
  });
  test("accepts HTTPS, loopback, and RFC 8252 private-use callbacks while rejecting unsafe redirects", () => {
    for (const uri of [
      "https://vscode.dev/redirect",
      "https://www.cursor.com/agents/mcp/oauth/callback",
      "http://127.0.0.1:33418",
      "http://localhost:8787/callback",
      "http://[::1]:49152/oauth/callback",
      "cursor://anysphere.cursor-mcp/oauth/callback",
      "my-app+desktop://oauth/callback",
    ]) {
      expect(parseRedirectUri(uri)).not.toBeNull();
    }
    for (const uri of [
      "http://example.com/callback",
      "https://127.0.0.1/callback",
      "https://user@example.com/callback",
      "https://example.com/callback#fragment",
      "https://example.com/*",
      "cursor://anysphere.cursor-mcp/oauth/callback#fragment",
      "javascript://oauth/callback",
      "data://oauth/callback",
      "file://oauth/callback",
      "ws://oauth/callback",
      // Browser launchers and host-less app links would hide the real destination on the consent page.
      "microsoft-edge:https://evil.example/cb",
      "x-safari-https://evil.example/cb",
      "googlechrome://evil.example/cb",
      "ms-settings://privacy",
      "myapp:/oauth/callback",
      "myapp:oauth/callback",
    ]) {
      expect(parseRedirectUri(uri)).toBeNull();
    }
  });
  test("ignores only a loopback port when matching a registered redirect", () => {
    expect(redirectMatches("http://127.0.0.1:33418", "http://127.0.0.1:55221")).toBe(true);
    expect(redirectMatches("http://localhost:8787/callback", "http://localhost:49152/callback")).toBe(true);
    expect(redirectMatches("https://vscode.dev/redirect", "https://vscode.dev/redirect")).toBe(true);
    expect(redirectMatches("https://example.com:443/callback", "https://example.com:444/callback")).toBe(false);
    expect(redirectMatches("http://localhost:3000/callback", "http://localhost:3001/other")).toBe(false);
    expect(
      redirectMatches("cursor://anysphere.cursor-mcp/oauth/callback", "cursor://anysphere.cursor-mcp/oauth/callback"),
    ).toBe(true);
    expect(redirectMatches("cursor://anysphere.cursor-mcp/oauth/callback", "other://oauth/callback")).toBe(false);
    expect(
      redirectMatches("cursor://anysphere.cursor-mcp/oauth/callback", "CURSOR://anysphere.cursor-mcp/oauth/callback"),
    ).toBe(false);
  });
  test("requires S256 PKCE", () => {
    const verifier = "a".repeat(43);
    const challenge = Buffer.from(new Uint8Array(32)).toString("base64url");
    expect(pkceS256(verifier, challenge)).toBe(false);
    expect(pkceS256(verifier, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).toBe(false);
  });
  test("redirect-set limiter key is stable", () => {
    expect(redirectSetKey(["https://b.example", "https://a.example"])).toBe(
      redirectSetKey(["https://a.example", "https://b.example"]),
    );
  });
  test("keeps the named OAuth security events and has no CIMD fetch path", async () => {
    const source = await Bun.file("src/connect/oauth/routes.ts").text();
    expect(source).toContain('event: "connect.refresh_reuse_revoked"');
    expect(source).toContain('event: "connect.code_replay"');
    expect(source).toContain('event: "connect.token_error"');
    expect(source).not.toContain("fetch(");
  });
});

describe("instance scopes", () => {
  test("the instance pair is wire-visible as exactly `instance content:read`", () => {
    expect(INSTANCE_OAUTH_SCOPES).toEqual(["instance", "content:read"]);
  });

  test("the instance pair parses alone and never carries read or chat", () => {
    expect(parseRequestedScopes("instance content:read")).toEqual(["instance", "content:read"]);
    expect(parseRequestedScopes(["content:read", "instance"])).toEqual(["instance", "content:read"]);
    for (const raw of [
      "instance",
      "content:read",
      "read instance content:read",
      "instance content:read chat",
      "instance instance content:read",
    ]) {
      expect(() => parseRequestedScopes(raw)).toThrow(OAuthRequestError);
    }
  });

  test("MCP scopes keep their rules", () => {
    expect(parseRequestedScopes("read chat")).toEqual(["read", "chat"]);
    expect(parseRequestedScopes("read")).toEqual(["read"]);
    expect(() => parseRequestedScopes("chat")).toThrow(OAuthRequestError);
  });

  test("only a team owner may be granted the instance scope", () => {
    expect(() => requireInstanceGrantOwner(["instance", "content:read"], "owner")).not.toThrow();
    for (const role of ["admin", "member", null]) {
      expect(() => requireInstanceGrantOwner(["instance", "content:read"], role)).toThrow(/team owner/);
    }
    expect(() => requireInstanceGrantOwner(["read", "chat"], null)).not.toThrow();
  });
});
