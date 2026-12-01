// Public-only test (open-source edition): Cursor runs only on Awesomic's cloud runtime and the
// self-host worker image has no `opencode` CLI, so no picker or welcome strip offers either.
import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { ModelTagStrip } from "@/components/new-task/new-task-onboarding-models-parts";
import {
  agentModelPickerGroups,
  DEFAULT_AGENT_MODEL_TOGGLES,
  enabledAgentModelOptions,
} from "@/lib/agent-model-toggles";
import { AGENT_MODEL_OPTIONS, AGENT_PROVIDERS, DEFAULT_AGENT_MODEL_ID } from "@/lib/agent-models";
import { allowedCatalogModelIds } from "@/lib/team-model-allowlist";

const HIDDEN = ["cursor", "opencode"] as const;

describe("model pickers on a self-hosted Studio", () => {
  test("offer no Cursor or OpenCode provider or model", () => {
    expect(AGENT_PROVIDERS.map((entry) => entry.id)).toEqual(["codex", "claude"]);
    for (const provider of HIDDEN) {
      expect(AGENT_MODEL_OPTIONS.filter((option) => option.provider === provider)).toEqual([]);
      expect(enabledAgentModelOptions(DEFAULT_AGENT_MODEL_TOGGLES).some((option) => option.provider === provider)).toBe(
        false,
      );
    }
    expect(allowedCatalogModelIds(null)).toEqual(AGENT_MODEL_OPTIONS.map((option) => option.id));
  });

  test("the composer's groups are Codex and Claude Code only", () => {
    const groups = agentModelPickerGroups(DEFAULT_AGENT_MODEL_TOGGLES, DEFAULT_AGENT_MODEL_ID);
    expect(groups.map((group) => group.provider)).toEqual(["codex", "claude"]);
  });

  test("the welcome's model strip names no agent this edition cannot run", () => {
    const html = renderToString(<ModelTagStrip />);
    expect(html).toContain("Claude");
    expect(html).toContain("Codex");
    expect(html).not.toMatch(/Cursor|OpenCode|Grok|GLM/);
  });
});
