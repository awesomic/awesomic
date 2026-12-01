import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentProviderId } from "../../../shared/types/events.ts";
import { loadRuntimeCapabilityConfig } from "../../capabilities/runtime-config.ts";
import { resolveExternalChatContextRoot } from "../../chat-context-paths.ts";
import { resolveProviderStatePaths } from "../../providers/provider-state-paths.ts";
import { installWorkspaceCapabilities } from "../bootstrap.ts";
import { type CanonicalAgent, loadCanonicalAgents } from "../capability-loader.ts";
import { codexAgentRoleFileName, renderCodexAgent } from "../generate-codex.ts";

const SHIPPED_AGENT_ROOT = join(process.cwd(), "src/agent/capabilities/agents");
const SESSION_ID = "00000000-0000-4000-8000-0000000038a8";
const PROJECT_ID = "10000000-0000-4000-8000-0000000038a8";

let tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.map((root) => rm(root, { recursive: true, force: true })));
  tempRoots = [];
});

async function tempRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

function parseRole(content: string): Record<string, unknown> {
  return Bun.TOML.parse(content) as Record<string, unknown>;
}

const SAMPLE: CanonicalAgent = {
  name: "probe-specialist",
  description: 'Edge "quotes", a back\\slash, and a\ttab.',
  prompt: 'Line one.\nA """triple""" run, a back\\slash, a lone \r return, a \u007f delete, and "trailing"',
  models: {},
  tools: ["Read", "Bash"],
  mcpServers: [],
};

/**
 * The specialist roster reaches each provider through the one channel that
 * provider's pinned CLI actually reads (issue #3888). The record is keyed by
 * every provider id, so a new provider fails to compile until it states how
 * specialists reach it.
 */
const SPECIALIST_CHANNEL: Record<AgentProviderId, "sdk-agents" | "codex-agent-roles" | "root-prompt" | "none"> = {
  // SDK `agents` option on the host, CLI `--agents` in a sandbox.
  claude: "sdk-agents",
  // Codex 0.160 loads `<CODEX_HOME>/agents/*.toml` as `spawn_agent` roles.
  codex: "codex-agent-roles",
  // cursor-agent 2026.07.20 loads subagents only from the project's own
  // `.cursor/agents` / `.claude/agents`, which Studio never writes.
  cursor: "root-prompt",
  // Out of scope for #3888; OpenCode receives no Studio roster today.
  opencode: "none",
};

describe("Codex agent roles", () => {
  test("every canonical agent renders a Codex agent-role TOML file with the required fields", async () => {
    const agents = await loadCanonicalAgents(SHIPPED_AGENT_ROOT);
    expect(agents.length).toBeGreaterThan(0);

    for (const agent of agents) {
      expect(codexAgentRoleFileName(agent.name)).toBe(`${agent.name}.toml`);
      const role = parseRole(renderCodexAgent(agent));
      expect(role.name).toBe(agent.name);
      expect(role.description).toBe(agent.description);
      expect(typeof role.developer_instructions).toBe("string");
      expect(role.developer_instructions as string).toContain(agent.prompt.trim().split("\n")[0] ?? "");
      // Canonical agents ship no pin: the role inherits the turn's model.
      expect(role.model).toBeUndefined();
      // Codex ignores session keys (sandbox, approvals, MCP) in a role file; Studio writes none.
      expect(Object.keys(role).sort()).toEqual(["description", "developer_instructions", "name"]);
    }
  });

  test("hostile text survives the TOML round trip exactly", () => {
    const role = parseRole(renderCodexAgent(SAMPLE));
    expect(role.name).toBe(SAMPLE.name);
    expect(role.description).toBe(SAMPLE.description);
    expect(role.developer_instructions as string).toContain(SAMPLE.prompt);
  });

  test("a deliberate per-agent pin renders as the role's model", () => {
    const role = parseRole(renderCodexAgent({ ...SAMPLE, models: { codex: "gpt-5.6-terra" } }));
    expect(role.model).toBe("gpt-5.6-terra");
  });

  test("installation writes one TOML role per canonical agent where a project chat's CODEX_HOME reads it", async () => {
    const artifactsRoot = await tempRoot("somic-specialists-");
    const projectRoot = join(artifactsRoot, "projects", PROJECT_ID);
    const contextRoot = resolveExternalChatContextRoot(projectRoot, PROJECT_ID, "launch-page");
    await mkdir(projectRoot, { recursive: true });
    await installWorkspaceCapabilities(contextRoot, process.cwd());

    const agents = await loadCanonicalAgents(SHIPPED_AGENT_ROOT);
    const codexHome = resolveProviderStatePaths(projectRoot, contextRoot).codexHome;
    const roleFiles = (await readdir(join(codexHome, "agents"))).sort();
    expect(roleFiles).toEqual(agents.map((agent) => codexAgentRoleFileName(agent.name)).sort());
    for (const file of roleFiles) {
      expect(parseRole(await readFile(join(codexHome, "agents", file), "utf-8")).name).toBeDefined();
    }
  });
});

describe("specialist roster reaches every provider", () => {
  for (const provider of Object.keys(SPECIALIST_CHANNEL) as AgentProviderId[]) {
    test(`${provider}: ${SPECIALIST_CHANNEL[provider]}`, async () => {
      const agents = await loadCanonicalAgents(SHIPPED_AGENT_ROOT);
      const config = await loadRuntimeCapabilityConfig({ provider, sessionId: SESSION_ID, cwdPath: "/tmp/x", env: {} });
      const prompt = config.runtimeCapabilityPrompt ?? "";
      const channel = SPECIALIST_CHANNEL[provider];

      if (channel === "sdk-agents") {
        expect(Object.keys(config.agents ?? {}).sort()).toEqual(agents.map((agent) => agent.name).sort());
      } else {
        expect(config.agents).toBeUndefined();
      }

      for (const agent of agents) {
        const listed = prompt.includes(`- ${agent.name} — ${agent.description}`);
        expect(listed).toBe(channel === "root-prompt");
      }
      expect(prompt.includes(".codex/agents/")).toBe(channel === "root-prompt");
    });
  }
});
