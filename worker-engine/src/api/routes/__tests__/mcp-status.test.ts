import { describe, expect, test } from "bun:test";
import { computeInstallationStatus } from "../mcp-status.ts";

describe("computeInstallationStatus", () => {
  test("configured immediately when no secrets are required", () => {
    expect(computeInstallationStatus({}, [])).toBe("configured");
    expect(computeInstallationStatus({ OPTIONAL: { required: false } }, [])).toBe("configured");
  });

  test("needs_config until every required secret is stored", () => {
    expect(computeInstallationStatus({ API_KEY: { required: true } }, [])).toBe("needs_config");
    expect(computeInstallationStatus({ API_KEY: { required: true } }, ["API_KEY"])).toBe("configured");
    expect(computeInstallationStatus({ A: { required: true }, B: { required: true } }, ["A"])).toBe("needs_config");
  });

  test("oauth-required tools stay needs_config (no header-secret path)", () => {
    expect(computeInstallationStatus({ oauth: { required: true } }, [])).toBe("needs_config");
  });

  test("stored OAuth access-token headers configure direct tools", () => {
    const schema = { SLACK_MCP_ACCESS_TOKEN: { type: "oauth_access_token", required: true } };
    expect(computeInstallationStatus(schema, [])).toBe("needs_config");
    expect(computeInstallationStatus(schema, ["SLACK_MCP_ACCESS_TOKEN"])).toBe("configured");
  });
});
