// Public-only test (open-source edition): a model this edition does not offer (Cursor, OpenCode) is
// absent from every lookup, not only from the pickers — a direct Explore link, a stored pick and a
// provider default all land on an offered model.
import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { AgentDetailBody } from "@/components/explore/detail/AgentDetailBody";
import {
  DEFAULT_AGENT_MODEL_ID,
  getDefaultAgentModelForProvider,
  getModel,
  isModelId,
  MODELS,
  normalizeAgentModelId,
} from "@/lib/agent-models";

const store: Record<string, string> = {};
if (typeof globalThis.localStorage === "undefined") {
  Object.defineProperty(globalThis, "localStorage", {
    value: {
      getItem: (key: string) => store[key] ?? null,
      setItem: (key: string, value: string) => {
        store[key] = value;
      },
      removeItem: (key: string) => {
        delete store[key];
      },
    },
    writable: true,
  });
}

const HIDDEN_IDS = ["cursor/gemini-3.8-flash-high", "cursor/cursor-grok-4.6-high", "z-ai/glm-5.3"];

function renderAgentPage(modelId: string): string {
  return renderToString(
    <MemoryRouter>
      <AgentDetailBody modelId={modelId} />
    </MemoryRouter>,
  );
}

describe("model lookups on a self-hosted Studio", () => {
  test("the model table holds only Codex and Claude Code models", () => {
    expect([...new Set(MODELS.map((model) => model.provider))]).toEqual(["codex", "claude"]);
    for (const id of HIDDEN_IDS) {
      expect(isModelId(id)).toBe(false);
      expect(getModel(id as never).provider).not.toMatch(/cursor|opencode/);
    }
  });

  test("a direct link to a Cursor or OpenCode agent page offers nothing to pick", () => {
    for (const id of HIDDEN_IDS) {
      const html = renderAgentPage(id);
      expect(html).not.toContain("Use for this message");
      expect(html).not.toMatch(/Cursor|OpenCode|Grok|GLM/);
    }
    expect(renderAgentPage(DEFAULT_AGENT_MODEL_ID)).toContain("Use for this message");
  });

  test("a stored or linked hidden id restores as the default", () => {
    for (const id of [
      ...HIDDEN_IDS,
      "cursor/gemini-3.6-flash-high",
      "cursor/cursor-grok-4.5-high",
      "cursor/glm-5.2-high",
    ]) {
      expect(normalizeAgentModelId(id)).toBe(DEFAULT_AGENT_MODEL_ID);
    }
    expect(getDefaultAgentModelForProvider("cursor")).toBe(DEFAULT_AGENT_MODEL_ID);
    expect(getDefaultAgentModelForProvider("opencode")).toBe(DEFAULT_AGENT_MODEL_ID);
  });

  test("saved preferences naming a Cursor model come back on an offered one", async () => {
    const { STORAGE_KEYS } = await import("@/lib/storage-keys");
    localStorage.setItem(
      STORAGE_KEYS.userPreferences,
      JSON.stringify({
        version: 10,
        state: {
          agentProvider: "cursor",
          agentModel: "cursor/gemini-3.8-flash-high",
          favoriteAgentModel: "cursor/gemini-3.6-flash-high",
          agentModelByTask: { "task-1": "cursor/cursor-grok-4.6-high" },
        },
      }),
    );
    const { useUserPreferencesStore } = await import("@/stores/user-preferences-store");
    await useUserPreferencesStore.persist.rehydrate();
    const state = useUserPreferencesStore.getState();
    expect(state.agentModel).toBe(DEFAULT_AGENT_MODEL_ID);
    expect(state.favoriteAgentModel).toBe(DEFAULT_AGENT_MODEL_ID);
    expect(state.agentProvider).toBe("codex");
    expect(state.agentModelByTask).toEqual({});
  });
});
