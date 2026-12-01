import { describe, expect, test } from "bun:test";
import type { Options as ClaudeSdkOptions } from "@anthropic-ai/claude-agent-sdk";
import { loadRuntimeCapabilityConfig } from "../../../capabilities/runtime-config.ts";
import { inSandboxMcpServers } from "../../sandbox-mcp.ts";
import { sandboxAgentsForClaude } from "../sandbox-agents.ts";

type ClaudeAgents = NonNullable<ClaudeSdkOptions["agents"]>;

describe("sandboxAgentsForClaude", () => {
  test("removes host-only MCP contracts and rewrites deploy output to workspace files", () => {
    const agents: ClaudeAgents = {
      designer: {
        description: "Builds a landing page",
        prompt: [
          "Write the complete HTML with `mcp__deploy__deploy_preview`.",
          "Do NOT use `Write` for HTML output — `mcp__deploy__deploy_preview` is canonical.",
        ].join("\n"),
        tools: ["Read", "mcp__browser__browse_url", "mcp__deploy__deploy_preview"],
        mcpServers: ["browser", "deploy"],
        skills: ["landing-page-craft"],
        model: "claude-opus-4-8",
      },
    };

    const result = sandboxAgentsForClaude(agents, { browser: {} });

    expect(result?.designer).toEqual({
      description: "Builds a landing page",
      prompt: expect.stringContaining("## Sandbox Output Contract"),
      tools: ["Read", "mcp__browser__browse_url", "Write"],
      mcpServers: ["browser"],
      skills: ["landing-page-craft"],
      model: "claude-opus-4-8",
    });
    expect(result?.designer?.prompt).toContain("./index.html");
    expect(result?.designer?.prompt).toContain("`Write` is canonical for HTML output in the sandbox.");
    expect(result?.designer?.prompt).not.toContain("deploy_preview");
    expect(result?.designer?.prompt).not.toContain("mcp__deploy__");

    expect(agents.designer?.tools).toContain("mcp__deploy__deploy_preview");
    expect(agents.designer?.mcpServers).toContain("deploy");
  });

  test("filters every unavailable MCP tool while preserving built-ins and available servers", () => {
    const agents: ClaudeAgents = {
      researcher: {
        description: "Researches",
        prompt: "Research with the tools that are available.",
        tools: [
          "Read",
          "WebSearch",
          "mcp__browser__browse_url",
          "mcp__imagegen__generate_image",
          "mcp__project_files__list_available_projects",
        ],
        mcpServers: ["browser", "imagegen", "project_files"],
        disallowedTools: ["Write"],
        maxTurns: 4,
      },
    };

    const result = sandboxAgentsForClaude(agents, {
      browser: {},
      project_files: {},
    });

    expect(result?.researcher).toEqual({
      description: "Researches",
      prompt: "Research with the tools that are available.",
      tools: ["Read", "WebSearch", "mcp__browser__browse_url", "mcp__project_files__list_available_projects"],
      mcpServers: ["browser", "project_files"],
      disallowedTools: ["Write"],
      maxTurns: 4,
    });
  });

  test("returns undefined when there are no agent definitions", () => {
    expect(sandboxAgentsForClaude(undefined, {})).toBeUndefined();
  });

  test("keeps the complete canonical roster runnable under the real sandbox MCP subset", async () => {
    const config = await loadRuntimeCapabilityConfig({
      provider: "claude",
      sessionId: "00000000-0000-4000-8000-000000000842",
      cwdPath: "/vercel/sandbox/artifacts/pr-842",
      env: {},
    });
    const mcpServers = inSandboxMcpServers(config.mcpServers, {
      cwd: "/vercel/sandbox/artifacts/pr-842",
      proxyToken: "sbx_test",
      proxyBaseUrl: "https://studio.example.com",
    });
    const agents = sandboxAgentsForClaude(config.agents, mcpServers);
    const availableServers = new Set(Object.keys(mcpServers));

    expect(Object.keys(agents ?? {})).toHaveLength(15);
    for (const [name, definition] of Object.entries(agents ?? {})) {
      for (const server of definition.mcpServers ?? []) {
        expect(typeof server, `${name} must use a top-level MCP server reference`).toBe("string");
        expect(availableServers.has(server as string), `${name} references unavailable MCP server ${server}`).toBe(
          true,
        );
      }
      for (const tool of definition.tools ?? []) {
        const server = tool.match(/^mcp__(.+?)__/)?.[1];
        if (server) {
          expect(availableServers.has(server), `${name} references unavailable MCP tool ${tool}`).toBe(true);
        }
      }
      expect(definition.prompt).not.toContain("mcp__deploy__");
      expect(definition.prompt).not.toContain("deploy_preview");
    }

    for (const name of ["designer", "web-app-builder", "motion-designer"]) {
      expect(agents?.[name]?.prompt).toContain("## Sandbox Output Contract");
      expect(agents?.[name]?.prompt).toContain("./index.html");
      expect(agents?.[name]?.tools).toContain("Write");
    }
  });
});
