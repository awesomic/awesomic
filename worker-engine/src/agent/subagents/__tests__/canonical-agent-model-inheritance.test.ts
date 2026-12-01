import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { DEFAULT_MODEL_BY_PROVIDER } from "@/agent/default-models.ts";
import { loadRuntimeCapabilityConfig } from "../../capabilities/runtime-config.ts";
import { codexCliArgs } from "../../providers/codex/tool-config.ts";
import { loadCanonicalAgents } from "../capability-loader.ts";
import { renderCodexAgent } from "../generate-codex.ts";

const SHIPPED_AGENT_ROOT = join(process.cwd(), "src/agent/capabilities/agents");

/**
 * A `models.*` pin overrides the model the user chose in the picker, and an absolute
 * model id has no producer/consumer relation to that picker — so it silently drifts a
 * generation behind the moment the picker moves (it did, from 2026-05-19 until this
 * test). These assertions derive the roster from the shipped directory rather than
 * listing agent names, so a newly added agent is covered the day it lands.
 */
describe("shipped canonical agents inherit the turn's model", () => {
  test("no shipped agent pins a provider model", async () => {
    const agents = await loadCanonicalAgents(SHIPPED_AGENT_ROOT);

    expect(agents.length).toBeGreaterThan(0);
    expect(
      agents
        .filter((agent) => agent.models.claude !== undefined || agent.models.codex !== undefined)
        .map((agent) => `${agent.name}: claude=${agent.models.claude} codex=${agent.models.codex}`),
    ).toEqual([]);
  });

  test("Claude subagent definitions ask the SDK to inherit the user's main model", async () => {
    const config = await loadRuntimeCapabilityConfig({
      provider: "claude",
      sessionId: "00000000-0000-4000-8000-00000000f00d",
      cwdPath: "/tmp/somic-task",
      env: {},
    });

    const definitions = Object.entries(config.agents ?? {});
    expect(definitions.length).toBeGreaterThan(0);
    // "inherit", not an omitted field: the SDK falls back to a configured default
    // subagent model when `model` is omitted, which is not the user's pick.
    expect(definitions.filter(([, definition]) => definition.model !== "inherit").map(([name]) => name)).toEqual([]);
  });

  test("generated Codex agent roles omit `model`, and a pin still renders when set", async () => {
    const agents = await loadCanonicalAgents(SHIPPED_AGENT_ROOT);
    const sample = agents[0];
    if (!sample) throw new Error("no shipped canonical agents found");

    for (const agent of agents) {
      expect(Bun.TOML.parse(renderCodexAgent(agent))).not.toHaveProperty("model");
    }
    // A deliberate per-agent pin still renders; whether any agent should carry one is
    // a product decision, not a refresh.
    expect(Bun.TOML.parse(renderCodexAgent({ ...sample, models: { codex: "gpt-5.6-terra" } }))).toHaveProperty(
      "model",
      "gpt-5.6-terra",
    );
  });

  /**
   * A Codex agent role with no `model` inherits the parent turn's model. Rendering
   * proves the roles name none; this proves the parent turn runs on the selected
   * model — it reaches the CLI as `--model`. A role with no pin and a launch that
   * ignored the selection would still run on the default.
   */
  test("a Codex launch carries the turn's selected model", () => {
    // Deliberately not the provider default: the point is that the SELECTED
    // model reaches the launch, which a value equal to the default cannot show.
    const selected = "gpt-5.6-sol";
    const args = codexCliArgs({ prompt: "delegate this", model: selected });

    const at = args.indexOf("--model");
    expect(at).toBeGreaterThan(-1);
    expect(args[at + 1]).toBe(selected);
    expect(args).not.toContain(DEFAULT_MODEL_BY_PROVIDER.codex);
  });
});
