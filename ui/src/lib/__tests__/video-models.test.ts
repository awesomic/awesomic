import { describe, expect, it, test } from "bun:test";
import { IMAGE_MODELS } from "../image-models";
import {
  DEFAULT_VIDEO_MODEL_ID,
  getVideoModel,
  getVideoStudioModelOption,
  IMAGE_GEN_MODELS,
  normalizeVideoModelId,
  PROJECT_DEFAULT_MODEL_VALUE,
  VIDEO_GEN_MODELS,
  VIDEO_MODEL_IDS,
  VIDEO_MODEL_OPTIONS,
  VIDEO_MODELS,
} from "../video-models";

const videoOption = (id: string) => VIDEO_MODEL_OPTIONS.find((option) => option.id === id);

describe("video studio model catalog", () => {
  test("uses the empty string as the project-default sentinel the worker understands", () => {
    expect(PROJECT_DEFAULT_MODEL_VALUE).toBe("");
    expect(VIDEO_GEN_MODELS[0]).toMatchObject({ value: "", label: "Default (project)", tier: "default" });
    expect(IMAGE_GEN_MODELS[0]).toEqual({ value: "", label: "Default (project)" });
  });

  test("offers exactly the agent video catalog plus the project default", () => {
    expect(new Set(VIDEO_GEN_MODELS.map((option) => option.value))).toEqual(
      new Set([PROJECT_DEFAULT_MODEL_VALUE, ...VIDEO_MODEL_IDS]),
    );
  });

  test("offers exactly the edit-capable image catalog plus the project default", () => {
    const editCapable = IMAGE_MODELS.filter((model) => model.supportsEdit).map((model) => model.id);
    expect(new Set(IMAGE_GEN_MODELS.map((option) => option.value))).toEqual(
      new Set([PROJECT_DEFAULT_MODEL_VALUE, ...editCapable]),
    );
  });

  test("never offers a model that would throw on the image node's edit path", () => {
    const offered = IMAGE_GEN_MODELS.map((option) => option.value).filter(Boolean);
    for (const id of offered) {
      expect(IMAGE_MODELS.find((model) => model.id === id)?.supportsEdit).toBe(true);
    }
    expect(offered.length).toBeGreaterThan(0);
  });

  test("keeps guarded Seedance model choices", () => {
    expect(getVideoStudioModelOption("bytedance/seedance-2.0-fast")).toMatchObject({
      label: "Seedance 2.0 Fast",
      tier: "premium",
      hint: expect.stringContaining("720p"),
      estimatedCostLevel: "high",
      capabilities: {
        textToVideo: true,
        frameImages: ["first_frame", "last_frame"],
        inputReferences: true,
      },
    });
    expect(getVideoStudioModelOption("bytedance/seedance-2.0")).toMatchObject({
      label: "Seedance 2.0",
      tier: "premium",
      estimatedCostLevel: "high",
      capabilities: {
        textToVideo: true,
        frameImages: ["first_frame", "last_frame"],
        inputReferences: true,
      },
    });
  });

  test("keeps all configured video models explicit about supported input modes", () => {
    for (const model of VIDEO_GEN_MODELS) {
      expect(model.capabilities.textToVideo).toBe(true);
      expect(model.capabilities.frameImages.every((kind) => kind === "first_frame" || kind === "last_frame")).toBe(
        true,
      );
      expect(typeof model.capabilities.inputReferences).toBe("boolean");
    }
  });

  test("carries the provider duration sets the studio derives its clip bounds from", () => {
    expect(getVideoStudioModelOption(PROJECT_DEFAULT_MODEL_VALUE).capabilities.supportedDurationSeconds).toBeNull();
    expect(getVideoStudioModelOption("google/veo-3.1-lite").capabilities.supportedDurationSeconds).toEqual([4, 6, 8]);
    expect(getVideoStudioModelOption("google/veo-3.1-fast").capabilities.supportedDurationSeconds).toEqual([4, 6, 8]);
    expect(getVideoStudioModelOption("bytedance/seedance-2.0").capabilities.supportedDurationSeconds).toEqual([
      4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
    ]);
    expect(getVideoStudioModelOption("bytedance/seedance-2.0-fast").capabilities.supportedDurationSeconds).toEqual([
      4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
    ]);
    expect(getVideoStudioModelOption("kwaivgi/kling-v3.0-pro").capabilities.supportedDurationSeconds).toEqual([
      3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
    ]);
    expect(getVideoStudioModelOption("alibaba/wan-2.7").capabilities.supportedDurationSeconds).toEqual([
      2, 3, 4, 5, 6, 7, 8, 9, 10,
    ]);
  });

  test("falls back to custom model metadata for unknown persisted values", () => {
    expect(getVideoStudioModelOption("custom/provider-video")).toEqual({
      value: "custom/provider-video",
      label: "custom/provider-video",
      tier: "standard",
      hint: "Custom model configured on this node.",
      estimatedCostLevel: "medium",
      capabilities: {
        textToVideo: true,
        frameImages: ["first_frame"],
        inputReferences: false,
        supportedDurationSeconds: null,
      },
    });
  });
});

describe("agent video-models", () => {
  it("normalizes unknown video models to the default", () => {
    expect(DEFAULT_VIDEO_MODEL_ID).toBe("google/veo-3.1-lite");
    expect(normalizeVideoModelId("missing/model")).toBe("google/veo-3.1-lite");
    expect(normalizeVideoModelId(undefined)).toBe("google/veo-3.1-lite");
  });

  it("resolves every catalog id through the lookup helpers", () => {
    for (const id of VIDEO_MODEL_IDS) {
      expect(getVideoModel(id).id).toBe(id);
      expect(videoOption(id)?.id).toBe(id);
      expect(normalizeVideoModelId(id)).toBe(id);
    }
  });

  it("migrates retired video models to their replacement instead of silently downgrading to the default", () => {
    const replacements: Readonly<Record<string, string>> = {
      "openai/sora-2-pro": "google/veo-3.1-fast",
      "google/veo-3.1": "google/veo-3.1-fast",
      "minimax/hailuo-2.3": "alibaba/wan-2.7",
    };
    for (const [retired, replacement] of Object.entries(replacements)) {
      expect(normalizeVideoModelId(retired)).toBe(replacement);
      expect(normalizeVideoModelId(retired)).not.toBe(DEFAULT_VIDEO_MODEL_ID);
    }
  });

  it("exposes the curated OpenRouter video catalog in provider order", () => {
    expect(VIDEO_MODEL_OPTIONS.map((model) => model.id)).toEqual([
      "google/veo-3.1-lite",
      "google/veo-3.1-fast",
      "bytedance/seedance-2.5",
      "bytedance/seedance-2.0",
      "bytedance/seedance-2.0-fast",
      "kwaivgi/kling-v3.0-pro",
      "alibaba/wan-3.0",
      "alibaba/wan-2.7",
    ]);
  });

  it("declares native audio for every curated model", () => {
    expect(Object.fromEntries(VIDEO_MODELS.map((model) => [model.id, model.hasAudio]))).toEqual({
      "google/veo-3.1-lite": true,
      "google/veo-3.1-fast": true,
      "bytedance/seedance-2.5": true,
      "bytedance/seedance-2.0": true,
      "bytedance/seedance-2.0-fast": true,
      "kwaivgi/kling-v3.0-pro": true,
      "alibaba/wan-3.0": true,
      "alibaba/wan-2.7": true,
    });
  });

  it("carries display names, provider brands, and hard-limit metadata", () => {
    expect(videoOption("google/veo-3.1-lite")?.label).toBe("Veo 3.1 Lite");
    expect(videoOption("google/veo-3.1-lite")?.brand).toBe("google");
    expect(videoOption("google/veo-3.1-fast")?.label).toBe("Veo 3.1 Fast");
    expect(videoOption("kwaivgi/kling-v3.0-pro")?.brand).toBe("kuaishou");
    expect(videoOption("kwaivgi/kling-v3.0-pro")?.resolutions).toEqual(["720p"]);
    expect(videoOption("bytedance/seedance-2.0-fast")?.resolutions).toEqual(["720p"]);
    expect(videoOption("alibaba/wan-2.7")?.durationLabel).toBe("2–10s");
    expect(videoOption("alibaba/wan-3.0")?.brand).toBe("alibaba");
    expect(videoOption("alibaba/wan-3.0")?.durationLabel).toBe("2–30s");
  });
});

test("offers Seedance 2.5 long clips and both editable GPT Image 2.5 variants", () => {
  expect(getVideoStudioModelOption("bytedance/seedance-2.5")).toMatchObject({
    label: "Seedance 2.5",
    capabilities: {
      frameImages: ["first_frame", "last_frame"],
      inputReferences: true,
      supportedDurationSeconds: Array.from({ length: 27 }, (_, i) => i + 4),
    },
  });
  for (const variant of ["sunburst", "flare"]) {
    expect(IMAGE_GEN_MODELS.some((model) => model.value === `openai/gpt-image-2.5-${variant}`)).toBe(true);
  }
});

test("offers Wan 3.0 alongside Wan 2.7 with first-frame-only keyframes up to 30 seconds", () => {
  expect(getVideoStudioModelOption("alibaba/wan-3.0")).toMatchObject({
    label: "Wan 3.0",
    capabilities: {
      frameImages: ["first_frame"],
      inputReferences: false,
      supportedDurationSeconds: Array.from({ length: 29 }, (_, i) => i + 2),
    },
  });
  expect(getVideoStudioModelOption("alibaba/wan-2.7").label).toBe("Wan 2.7");
});
