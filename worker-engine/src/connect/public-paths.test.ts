import { describe, expect, test } from "bun:test";
import { isConnectPublicPath } from "./public-paths.ts";

describe("connect public paths", () => {
  test("only exempts public protocol routes", () => {
    for (const path of [
      "/mcp",
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/oauth-authorization-server",
      "/connect/oauth/register",
      "/connect/oauth/token",
      "/connect/oauth/revoke",
    ]) {
      expect(isConnectPublicPath(path)).toBe(true);
    }
    for (const path of ["/mcp/extra", "/connect/oauth/consent", "/connect/oauth/token/extra", "/api/mcp"]) {
      expect(isConnectPublicPath(path)).toBe(false);
    }
  });
});
