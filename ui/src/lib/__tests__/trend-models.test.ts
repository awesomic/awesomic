import { describe, expect, it } from "bun:test";
import { AGENT_MODEL_IDS } from "../agent-models";
import catalog from "../generated/model-catalog.json";
import { IMAGE_MODEL_IDS } from "../image-models";
import { resolveTrendModel, TREND_HARNESS_IDS, TREND_MODEL_OPTIONS } from "../trend-models";
import { VIDEO_MODEL_IDS } from "../video-models";

describe("trend model lookup", () => {
  it("offers agents, selectable chat models, image and video models once each", () => {
    const ids = TREND_MODEL_OPTIONS.map((model) => model.id);
    expect(ids).toEqual([...TREND_HARNESS_IDS, ...AGENT_MODEL_IDS, ...IMAGE_MODEL_IDS, ...VIDEO_MODEL_IDS]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("resolves each kind with a label, vendor and, where a brand mark exists, a logo", () => {
    expect(resolveTrendModel("claude-code")).toMatchObject({
      label: "Claude Code",
      kind: "agent",
      vendor: "Anthropic",
    });
    expect(resolveTrendModel("claude-code").Logo).toBeDefined();
    expect(resolveTrendModel("claude-opus-5-5")).toMatchObject({ kind: "chat", vendor: "Anthropic" });
    expect(resolveTrendModel("google/gemini-3.1-flash-image")).toMatchObject({
      label: "Nano Banana 2",
      kind: "image",
      vendor: "Google DeepMind",
    });
    expect(resolveTrendModel("google/veo-3.1-lite")).toMatchObject({ label: "Veo 3.1 Lite", kind: "video" });
  });

  it("labels retired and Cursor runtime chat ids the pickers hide", () => {
    for (const row of catalog.models) {
      const model = resolveTrendModel(row.id);
      expect(model.kind).toBe("chat");
      expect(model.vendor).toBeDefined();
    }
    expect(resolveTrendModel("cursor/composer-2.5")).toMatchObject({ label: "Composer 2.5", vendor: "Cursor" });
    expect(resolveTrendModel("cursor/grok-4.7-high")).toMatchObject({ label: "Grok 4.7", vendor: "xAI" });
  });

  it("shows an unknown id as itself", () => {
    expect(resolveTrendModel("mystery/model")).toEqual({ id: "mystery/model", label: "mystery/model" });
  });
});
