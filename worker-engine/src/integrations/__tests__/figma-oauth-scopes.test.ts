import { describe, expect, test } from "bun:test";
import {
  FIGMA_OAUTH_READ_SCOPES,
  formatFigmaOAuthAuthorizeScopes,
  parseFigmaOAuthScopes,
  resolveFigmaOAuthAuthorizeScopes,
} from "../figma-oauth-scopes.ts";

describe("figma-oauth-scopes", () => {
  test("formats authorize scopes with Figma's comma separator", () => {
    expect(formatFigmaOAuthAuthorizeScopes(undefined)).toContain(
      "file_content:read,file_metadata:read,current_user:read",
    );
    expect(formatFigmaOAuthAuthorizeScopes(undefined)).not.toContain("file_content:read file_metadata:read");
  });

  test("requests file read scopes plus current user identity", () => {
    expect(FIGMA_OAUTH_READ_SCOPES).toEqual(["file_content:read", "file_metadata:read", "current_user:read"]);
    expect(formatFigmaOAuthAuthorizeScopes(undefined)).not.toContain("files:read");
    expect(formatFigmaOAuthAuthorizeScopes(undefined)).not.toContain("file_read");
    expect(formatFigmaOAuthAuthorizeScopes(undefined)).not.toContain("library_content:read");
    expect(formatFigmaOAuthAuthorizeScopes(undefined)).not.toContain("file_dev_resources:read");
  });

  test("normalizes deprecated deployment override scopes", () => {
    expect(resolveFigmaOAuthAuthorizeScopes("files:read")).toEqual([...FIGMA_OAUTH_READ_SCOPES]);
    expect(resolveFigmaOAuthAuthorizeScopes("file_read")).toEqual([...FIGMA_OAUTH_READ_SCOPES]);
    expect(resolveFigmaOAuthAuthorizeScopes("files:read current_user:read")).toEqual([...FIGMA_OAUTH_READ_SCOPES]);
    expect(resolveFigmaOAuthAuthorizeScopes("file_content:read file_metadata:read")).toEqual([
      "file_content:read",
      "file_metadata:read",
      "current_user:read",
    ]);
    expect(formatFigmaOAuthAuthorizeScopes("files:read")).toBe(
      "file_content:read,file_metadata:read,current_user:read",
    );
  });

  test("drops scopes that are not configured for Awesomic's Figma app", () => {
    expect(resolveFigmaOAuthAuthorizeScopes("projects:read unknown:scope")).toEqual([...FIGMA_OAUTH_READ_SCOPES]);
    expect(formatFigmaOAuthAuthorizeScopes("file_content:read current_user:read")).toBe(
      "file_content:read,file_metadata:read,current_user:read",
    );
  });

  test("parses Figma token scopes from either comma or space separated responses", () => {
    expect(parseFigmaOAuthScopes("file_content:read,file_metadata:read current_user:read")).toEqual([
      "file_content:read",
      "file_metadata:read",
      "current_user:read",
    ]);
    expect(parseFigmaOAuthScopes(undefined)).toEqual([]);
    expect(resolveFigmaOAuthAuthorizeScopes(undefined)).toEqual([...FIGMA_OAUTH_READ_SCOPES]);
  });
});
