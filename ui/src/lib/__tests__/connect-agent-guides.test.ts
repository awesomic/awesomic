import { describe, expect, it } from "bun:test";
import {
  buildConnectCommands,
  buildCursorDeeplink,
  buildVsCodeDeeplink,
  CONNECT_CLIENTS,
  IOS_CONNECT_CLIENTS,
  installPrompt,
} from "../../components/settings/connect-agent-guides";

describe("connect agent guide commands", () => {
  it("keeps the documented commands exact for a sample URL", () => {
    const commands = buildConnectCommands("https://studio.example/mcp");
    expect(commands).toMatchSnapshot();
    expect(commands.claudeCodeKey).toContain("Authorization: Bearer $AWESOMIC_API_KEY");
    expect(commands.claudeProject).toContain("$" + "{AWESOMIC_API_KEY}");
    expect(commands.codexKey).toContain("--bearer-token-env-var AWESOMIC_API_KEY");
    expect(commands.discoveryUrl).toBe("https://studio.example/.well-known/oauth-protected-resource");
  });

  it("builds secret-free app links and puts browser clients first on iOS", () => {
    expect(buildCursorDeeplink("https://studio.example/mcp")).toStartWith("cursor:");
    expect(buildVsCodeDeeplink("https://studio.example/mcp")).toStartWith("vscode:");
    expect(buildCursorDeeplink("https://studio.example/mcp")).not.toContain("AWESOMIC_API_KEY");
    expect(IOS_CONNECT_CLIENTS.slice(0, 3)).toEqual(["Claude", "ChatGPT", "Any MCP client"]);
  });

  it("builds paste-ready install prompts only for clients that can install the server themselves", () => {
    const sampleUrl = "https://studio.example/mcp";
    const prompts = Object.fromEntries(CONNECT_CLIENTS.map((client) => [client, installPrompt(client, sampleUrl)]));

    expect(prompts.Claude).toBeNull();
    expect(prompts.ChatGPT).toBeNull();
    for (const client of ["Claude Code", "Codex", "Cursor", "Any MCP client"] as const) {
      expect(prompts[client]?.split("\n").length).toBeLessThanOrEqual(8);
      expect(prompts[client]).toContain(sampleUrl);
      expect(prompts[client]).not.toContain("AWESOMIC_API_KEY");
      expect(prompts[client]).not.toContain("Bearer ");
    }
  });

  for (const client of CONNECT_CLIENTS) {
    it(`snapshots the ${client} install prompt`, () => {
      expect(installPrompt(client, "https://studio.example/mcp")).toMatchSnapshot();
    });
  }
});
