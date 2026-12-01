import { describe, expect, test } from "bun:test";
import { CAPABILITY_ROWS } from "@/agent/model-capabilities/catalog.ts";
import { IMAGE_GEN_MODELS, VIDEO_GEN_MODELS } from "@/tools/imagegen/model-catalog.ts";
import {
  detectedTrendModels,
  MAX_TREND_MODELS,
  normalizeTrendModelId,
  normalizeTrendModels,
  TREND_HARNESS_IDS,
  trendCategoryHint,
  trendModelKind,
} from "./models.ts";

describe("detected trend models", () => {
  test("keeps known ids once, agents first, then chat, image and video", () => {
    expect(
      detectedTrendModels([
        "google/veo-3.1-lite",
        "claude-opus-4-8",
        "nope",
        null,
        "google/gemini-3.1-flash-image",
        "claude",
        "cursor",
        "cursor/auto",
        "claude-opus-4-8[1m]",
      ]),
    ).toEqual(["claude-code", "cursor", "claude-opus-4-8[1m]", "google/gemini-3.1-flash-image", "google/veo-3.1-lite"]);
    expect(detectedTrendModels([])).toEqual([]);
  });

  test("hints a category only from media models; agents never decide it", () => {
    expect(trendCategoryHint(["claude-code", "claude-opus-5-5", "google/veo-3.1-lite"])).toBe("videos");
    expect(trendCategoryHint(["claude-code", "google/gemini-3.1-flash-image"])).toBe("posters");
    expect(trendCategoryHint(["claude-code", "claude-opus-5-5", "google/gemini-3.1-flash-image"])).toBeNull();
    expect(trendCategoryHint(["google/gemini-3.1-flash-image", "google/veo-3.1-lite"])).toBeNull();
    expect(trendCategoryHint(["claude-code", "claude-opus-5-5"])).toBeNull();
    expect(trendCategoryHint([])).toBeNull();
  });
});

describe("trend model catalog", () => {
  test("every chat, image and video catalog id and every harness id normalizes to itself", () => {
    const ids = [
      ...CAPABILITY_ROWS.map((row) => row.id),
      ...IMAGE_GEN_MODELS.map((model) => model.id),
      ...VIDEO_GEN_MODELS.map((model) => model.id),
      ...TREND_HARNESS_IDS,
    ];
    for (const id of ids) {
      expect(normalizeTrendModelId(id)).toBe(id);
      expect(trendModelKind(id)).not.toBeNull();
    }
  });

  test("cursor ids are real ids, cursor/auto is dropped, and the claude provider is the claude-code harness", () => {
    expect(normalizeTrendModelId("cursor/composer-2.5")).toBe("cursor/composer-2.5");
    expect(normalizeTrendModelId("cursor/auto")).toBeNull();
    expect(normalizeTrendModelId("claude")).toBe("claude-code");
    expect(normalizeTrendModelId("codex")).toBe("codex");
    expect(trendModelKind("claude-code")).toBe("agent");
    expect(trendModelKind("google/veo-3.1-lite")).toBe("video");
    expect(trendModelKind("google/gemini-3.1-flash-image")).toBe("image");
    expect(trendModelKind("claude-opus-5-5")).toBe("chat");
  });

  test("unknown or malformed spellings are not guessed", () => {
    for (const raw of ["", "gpt-4", "claude-opus-5-5-20260101", "CLAUDE-OPUS-5-5", "composer-2.5", 7, null]) {
      expect(normalizeTrendModelId(raw)).toBeNull();
    }
    expect(trendModelKind("claude")).toBeNull();
    expect(trendModelKind("nope")).toBeNull();
  });

  test("a list is normalized, deduped in order and capped", () => {
    expect(normalizeTrendModels(["claude", " claude-code ", "nope", "codex", "cursor/auto"])).toEqual([
      "claude-code",
      "codex",
    ]);
    const many = [...CAPABILITY_ROWS.map((row) => row.id), ...IMAGE_GEN_MODELS.map((model) => model.id)];
    expect(normalizeTrendModels(many)).toHaveLength(MAX_TREND_MODELS);
  });
});

describe("UI trend model picker parity", () => {
  test("every id the UI picker offers is a known server id", async () => {
    const ui = "../../../ui/src/lib";
    const { AGENT_MODEL_IDS } = await import(`${ui}/agent-models.ts`);
    const { IMAGE_MODEL_IDS } = await import(`${ui}/image-models.ts`);
    const { VIDEO_MODEL_IDS } = await import(`${ui}/video-models.ts`);
    // trend-models.ts pulls in React logos, so its harness list is read as text.
    const trendModelsSource = await Bun.file(new URL(`${ui}/trend-models.ts`, import.meta.url)).text();
    const harnessBlock = /export const TREND_HARNESS_IDS = \[([^\]]*)\] as const;/.exec(trendModelsSource)?.[1];
    const uiHarnessIds = [...(harnessBlock ?? "").matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    expect(uiHarnessIds).toEqual([...TREND_HARNESS_IDS]);

    const uiIds: string[] = [...uiHarnessIds, ...AGENT_MODEL_IDS, ...IMAGE_MODEL_IDS, ...VIDEO_MODEL_IDS];
    expect(uiIds.length).toBeGreaterThan(30);
    expect(uiIds.filter((id) => trendModelKind(id) === null)).toEqual([]);
  });
});
