import { describe, expect, test } from "bun:test";
import type { McpInstallation, McpServer } from "../../api/mcp";
import {
  buildAgentToolScopeOptions,
  connectionTestResultText,
  customAppConnectionDescription,
  customAppRemovalDescription,
  customAppSecretFields,
  defaultAgentToolScopeType,
  getAgentToolSecretFields,
  withInstallationHealth,
} from "../agent-tool-setup";

describe("getAgentToolSecretFields", () => {
  test("normalizes required secret labels and descriptions from catalog schema", () => {
    expect(
      getAgentToolSecretFields({
        GITHUB_PAT: {
          label: "GitHub personal access token",
          required: true,
          description: "Use a fine-grained token.",
        },
      }),
    ).toEqual([
      {
        key: "GITHUB_PAT",
        label: "GitHub personal access token",
        required: true,
        description: "Use a fine-grained token.",
      },
    ]);
  });

  test("falls back to a readable label for sparse schema fields", () => {
    expect(getAgentToolSecretFields({ API_KEY: { required: false }, token: "bad" })).toEqual([
      { key: "API_KEY", label: "Api Key", required: false },
      { key: "token", label: "Token", required: false },
    ]);
  });
});

describe("buildAgentToolScopeOptions", () => {
  test("prefers project scope, then chat, while always exposing team scope", () => {
    const options = buildAgentToolScopeOptions({
      projectId: "66666666-6666-4666-8666-666666666666",
      taskId: "77777777-7777-4777-8777-777777777777",
    });

    expect(options).toEqual([
      { scopeType: "project", scopeId: "66666666-6666-4666-8666-666666666666", label: "This project" },
      { scopeType: "task", scopeId: "77777777-7777-4777-8777-777777777777", label: "This chat" },
      { scopeType: "team", scopeId: null, label: "Team (global)" },
    ]);
    expect(defaultAgentToolScopeType(options)).toBe("project");
  });

  test("offers a private app only the chat scope its backend accepts", () => {
    const options = buildAgentToolScopeOptions({
      projectId: "66666666-6666-4666-8666-666666666666",
      taskId: "77777777-7777-4777-8777-777777777777",
      visibility: "private",
    });

    expect(options).toEqual([
      { scopeType: "task", scopeId: "77777777-7777-4777-8777-777777777777", label: "This chat" },
    ]);
    expect(defaultAgentToolScopeType(options)).toBe("task");
  });

  test("offers a private app no scope at all outside a chat", () => {
    expect(
      buildAgentToolScopeOptions({ projectId: "66666666-6666-4666-8666-666666666666", visibility: "private" }),
    ).toEqual([]);
  });

  test("defaults to team when opened outside project or chat context", () => {
    const options = buildAgentToolScopeOptions({});
    expect(options).toEqual([{ scopeType: "team", scopeId: null, label: "Team (global)" }]);
    expect(defaultAgentToolScopeType(options)).toBe("team");
  });
});

describe("customAppRemovalDescription", () => {
  test("promises only as much reach as the app's own scope", () => {
    expect(customAppRemovalDescription("Weather Notes", "user")).toBe(
      "Weather Notes will disappear from your own chats.",
    );
    expect(customAppRemovalDescription("Weather Notes", "project")).toBe(
      "Weather Notes will disappear from every chat in this project.",
    );
    expect(customAppRemovalDescription("Weather Notes", "team")).toBe(
      "Weather Notes will disappear from every project and chat on your team.",
    );
    expect(customAppRemovalDescription("Weather Notes", null)).toBe(
      "Weather Notes will disappear from every project and chat on your team.",
    );
  });
});

describe("custom app connection copy", () => {
  test("labels a custom app's saved key as an API key", () => {
    const fields = getAgentToolSecretFields({ api_key: { required: false, type: "token" } });
    expect(fields[0]?.label).toBe("Api Key");
    expect(customAppSecretFields(fields)[0]?.label).toBe("API key");
  });

  test("names the host it connects to and whether a key goes along", () => {
    expect(customAppConnectionDescription("https://weather.example.com/mcp", true)).toBe(
      "Connects to weather.example.com with the key you saved.",
    );
    expect(customAppConnectionDescription("https://weather.example.com/mcp", false)).toBe(
      "Connects to weather.example.com without a key.",
    );
    expect(customAppConnectionDescription("not a url", true)).toBe("Connects to its server with the key you saved.");
  });

  test("shows the server's sentence for a test result, else a plain verdict", () => {
    expect(connectionTestResultText({ ok: true, message: null })).toBe("Connected");
    expect(connectionTestResultText({ ok: false, message: "The server rejected the API key." })).toBe(
      "The server rejected the API key.",
    );
    expect(connectionTestResultText({ ok: false, message: "  " })).toBe("Connection failed");
  });
});

describe("withInstallationHealth", () => {
  const tool = {
    installationId: "inst-1",
    installationStatus: "configured",
    healthStatus: "healthy",
    lastCheckedAt: null,
    lastErrorCode: null,
    lastErrorMessage: null,
    connected: true,
  } as McpServer;
  const failed = {
    id: "inst-1",
    status: "configured",
    healthStatus: "failed",
    lastCheckedAt: "2026-10-05T12:00:00.000Z",
    lastErrorCode: "connect_failed",
    lastErrorMessage: "The server rejected the API key.",
  } as McpInstallation;

  test("applies a tested installation's health so badges update without a reload", () => {
    expect(withInstallationHealth(tool, failed)).toMatchObject({
      healthStatus: "failed",
      lastCheckedAt: "2026-10-05T12:00:00.000Z",
      lastErrorCode: "connect_failed",
      lastErrorMessage: "The server rejected the API key.",
      connected: true,
    });
    const healed = {
      ...failed,
      healthStatus: "healthy",
      lastErrorCode: null,
      lastErrorMessage: null,
    } as McpInstallation;
    expect(withInstallationHealth(withInstallationHealth(tool, failed), healed)).toMatchObject({
      healthStatus: "healthy",
      lastErrorMessage: null,
    });
  });

  test("ignores an installation that belongs to another app", () => {
    expect(withInstallationHealth(tool, { ...failed, id: "inst-2" })).toBe(tool);
  });
});
