import { describe, expect, test } from "bun:test";
import {
  buildMcpAuthHeaders,
  hasOAuthSecretSchema,
  isOAuthSecretField,
  normalizeSecretSchema,
  requiredSecretKeys,
} from "../mcp-secret-schema.ts";

describe("normalizeSecretSchema", () => {
  test("accepts objects and JSON strings, rejects arrays/garbage", () => {
    expect(normalizeSecretSchema({ API_KEY: { required: true } })).toEqual({ API_KEY: { required: true } });
    expect(normalizeSecretSchema('{"API_KEY":{"required":true}}')).toEqual({ API_KEY: { required: true } });
    expect(normalizeSecretSchema([])).toEqual({});
    expect(normalizeSecretSchema(null)).toEqual({});
    expect(normalizeSecretSchema("not json")).toEqual({});
    expect(normalizeSecretSchema({ A: "scalar" })).toEqual({ A: {} });
  });
});

describe("isOAuthSecretField / hasOAuthSecretSchema", () => {
  test("detects oauth by key name or explicit type", () => {
    expect(isOAuthSecretField("oauth", {})).toBe(true);
    expect(isOAuthSecretField("OAuth", {})).toBe(true);
    expect(isOAuthSecretField("token", { type: "oauth" })).toBe(true);
    expect(isOAuthSecretField("API_KEY", { type: "bearer" })).toBe(false);
  });

  test("hasOAuthSecretSchema flags any oauth field", () => {
    expect(hasOAuthSecretSchema({ oauth: { required: true } })).toBe(true);
    expect(hasOAuthSecretSchema({ API_KEY: { required: true } })).toBe(false);
    expect(hasOAuthSecretSchema({})).toBe(false);
  });
});

describe("requiredSecretKeys", () => {
  test("returns only fields marked required", () => {
    expect(requiredSecretKeys({ API_KEY: { required: true }, OPT: { required: false }, OTHER: {} })).toEqual([
      "API_KEY",
    ]);
    expect(requiredSecretKeys({})).toEqual([]);
  });
});

describe("buildMcpAuthHeaders", () => {
  test("defaults to Authorization: Bearer for a single api key", () => {
    expect(buildMcpAuthHeaders({ API_KEY: { required: true } }, { API_KEY: "sk-123" })).toEqual({
      Authorization: "Bearer sk-123",
    });
  });

  test("honors explicit header and prefix overrides", () => {
    expect(buildMcpAuthHeaders({ KEY: { header: "X-Api-Key", prefix: "" } }, { KEY: "abc" })).toEqual({
      "X-Api-Key": "abc",
    });
  });

  test("skips oauth fields and missing/empty values", () => {
    expect(
      buildMcpAuthHeaders(
        { oauth: { required: true }, API_KEY: { required: true }, UNSET: { required: false } },
        { oauth: "tok", API_KEY: "k", UNSET: "" },
      ),
    ).toEqual({ Authorization: "Bearer k" });
  });

  test("returns empty object when no header-auth secrets are present", () => {
    expect(buildMcpAuthHeaders({ oauth: { required: true } }, { oauth: "tok" })).toEqual({});
    expect(buildMcpAuthHeaders({}, {})).toEqual({});
  });

  test("strips CR/LF from the composed value (header-injection defence)", () => {
    expect(buildMcpAuthHeaders({ API_KEY: { required: true } }, { API_KEY: "abc\r\nX-Injected: 1" })).toEqual({
      Authorization: "Bearer abcX-Injected: 1",
    });
  });

  test("drops a non-token header name instead of writing it", () => {
    expect(buildMcpAuthHeaders({ KEY: { header: "Bad: Header\r\nEvil" } }, { KEY: "v" })).toEqual({});
  });
});
