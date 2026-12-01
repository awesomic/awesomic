import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { GENERATE_VIDEO_PARAM_NAMES, VIDEO_GEN_MODEL_IDS } from "../../mcp-imagegen.ts";
import {
  getVideoModelCapabilities,
  isSupportedVideoModel,
  supportsVideoDuration,
  supportsVideoInputMode,
  VIDEO_MODEL_CAPABILITY_IDS,
} from "../video-model-capabilities.ts";
import { VIDEO_DURATION_BOUNDS_SECONDS, VIDEO_MODEL_LIMITS } from "../video-model-limits.ts";

describe("video model capabilities", () => {
  test("pins one complete capability row for every curated backend model", () => {
    const expected = {
      "google/veo-3.1-lite": {
        frameImages: ["first_frame", "last_frame"],
        inputReferences: false,
        supportedDurationSeconds: [4, 6, 8],
        resolutions: ["720p", "1080p"],
        aspectRatios: ["16:9", "9:16"],
        hasAudio: true,
      },
      "google/veo-3.1-fast": {
        frameImages: ["first_frame", "last_frame"],
        inputReferences: false,
        supportedDurationSeconds: [4, 6, 8],
        resolutions: ["720p", "1080p"],
        aspectRatios: ["16:9", "9:16"],
        hasAudio: true,
      },
      "bytedance/seedance-2.5": {
        frameImages: ["first_frame", "last_frame"],
        inputReferences: true,
        supportedDurationSeconds: Array.from({ length: 27 }, (_, i) => i + 4),
        resolutions: ["720p"],
        aspectRatios: ["16:9", "9:16", "1:1"],
        hasAudio: true,
      },
      "bytedance/seedance-2.0": {
        frameImages: ["first_frame", "last_frame"],
        inputReferences: true,
        supportedDurationSeconds: null,
        resolutions: ["720p", "1080p"],
        aspectRatios: ["16:9", "9:16", "1:1"],
        hasAudio: true,
      },
      "bytedance/seedance-2.0-fast": {
        frameImages: ["first_frame", "last_frame"],
        inputReferences: true,
        supportedDurationSeconds: null,
        resolutions: ["720p"],
        aspectRatios: ["16:9", "9:16", "1:1"],
        hasAudio: true,
      },
      "kwaivgi/kling-v3.0-pro": {
        frameImages: ["first_frame", "last_frame"],
        inputReferences: false,
        supportedDurationSeconds: null,
        resolutions: ["720p"],
        aspectRatios: ["16:9", "9:16", "1:1"],
        hasAudio: true,
      },
      "alibaba/wan-3.0": {
        frameImages: ["first_frame"],
        inputReferences: false,
        supportedDurationSeconds: null,
        resolutions: ["720p", "1080p"],
        aspectRatios: ["16:9", "9:16", "1:1"],
        hasAudio: true,
      },
      "alibaba/wan-2.7": {
        frameImages: ["first_frame", "last_frame"],
        inputReferences: false,
        supportedDurationSeconds: null,
        resolutions: ["720p", "1080p"],
        aspectRatios: ["16:9", "9:16", "1:1"],
        hasAudio: true,
      },
    } as const;

    expect(
      Object.fromEntries(
        VIDEO_MODEL_CAPABILITY_IDS.map((model) => {
          const capabilities = getVideoModelCapabilities(model);
          const limits = VIDEO_MODEL_LIMITS[model];
          return [
            model,
            {
              frameImages: capabilities.frameImages,
              inputReferences: capabilities.inputReferences,
              supportedDurationSeconds: capabilities.supportedDurationSeconds,
              resolutions: limits?.resolutions,
              aspectRatios: limits?.aspectRatios,
              hasAudio: capabilities.hasAudio,
            },
          ];
        }),
      ),
    ).toEqual(expected);
  });

  test("pins UI/backend model ids and the simple-chat six-field contract", async () => {
    const uiCatalogSource = await Bun.file(
      resolve(import.meta.dir, "../../../../../ui/src/lib/video-models.ts"),
    ).text();
    const uiCatalogBlock = /export const VIDEO_MODELS:[\s\S]*?= \[([\s\S]*?)\] as const;/.exec(uiCatalogSource)?.[1];
    expect(uiCatalogBlock).toBeDefined();
    const uiIds = [...(uiCatalogBlock ?? "").matchAll(/\bid:\s*"([^"]+)"/g)].map((match) => match[1]);

    expect([...uiIds].sort()).toEqual([...VIDEO_MODEL_CAPABILITY_IDS].sort());
    expect((uiCatalogBlock?.match(/\bhasAudio:\s*true/g) ?? []).length).toBe(uiIds.length);
    expect(GENERATE_VIDEO_PARAM_NAMES).toEqual([
      "prompt",
      "seconds",
      "size",
      "first_frame",
      "model",
      "output_dir",
      "job_id",
    ]);
  });

  test("keeps prompt-only generation available for all configured models", () => {
    for (const model of VIDEO_MODEL_CAPABILITY_IDS) {
      expect(getVideoModelCapabilities(model).textToVideo).toBe(true);
    }
  });

  test("recognizes only curated, OpenRouter-verified models as supported", () => {
    for (const model of VIDEO_MODEL_CAPABILITY_IDS) {
      expect(isSupportedVideoModel(model)).toBe(true);
    }
    // Hallucinated / retired ids that OpenRouter 400s on must be rejected up front.
    expect(isSupportedVideoModel("bytedance/seedance-1-pro")).toBe(false);
    expect(isSupportedVideoModel("openai/sora-2")).toBe(false);
    expect(isSupportedVideoModel("")).toBe(false);
  });

  test("drops the retired ids that OpenRouter no longer serves or that lost their provider", () => {
    for (const model of ["openai/sora-2-pro", "google/veo-3.1", "minimax/hailuo-2.3"]) {
      expect(isSupportedVideoModel(model)).toBe(false);
    }
  });

  test("covers the same curated ids as the limits catalog so no model silently falls back", () => {
    // job-actions resolves ONE model and checks it against both catalogs; a model
    // in one but not the other means a silent fallback (first-frame-only here,
    // pass-through in limits). Keep the two curated id sets identical.
    expect([...VIDEO_MODEL_CAPABILITY_IDS].sort()).toEqual(Object.keys(VIDEO_MODEL_LIMITS).sort());
  });

  test("covers the same ids the MCP tool advertises to agents", () => {
    // generate_video's description is what the agent picks a model from. An id
    // advertised there but missing here reaches the provider unclamped, and one
    // missing there is a model the agent will never choose.
    expect([...VIDEO_MODEL_CAPABILITY_IDS].sort()).toEqual([...VIDEO_GEN_MODEL_IDS].sort());
  });

  test("marks every Veo model (including Fast) as first-frame and last-frame capable", () => {
    for (const model of ["google/veo-3.1-lite", "google/veo-3.1-fast"]) {
      expect(getVideoModelCapabilities(model)).toEqual({
        textToVideo: true,
        frameImages: ["first_frame", "last_frame"],
        inputReferences: false,
        hasAudio: true,
        supportedDurationSeconds: [4, 6, 8],
      });
    }
  });

  test("marks Kling and Wan as first-frame and last-frame capable without reference input", () => {
    for (const model of ["kwaivgi/kling-v3.0-pro", "alibaba/wan-2.7"]) {
      expect(getVideoModelCapabilities(model)).toEqual({
        textToVideo: true,
        frameImages: ["first_frame", "last_frame"],
        inputReferences: false,
        hasAudio: true,
        supportedDurationSeconds: null,
      });
      expect(supportsVideoInputMode(model, { firstFrame: true, lastFrame: true, references: false })).toEqual({
        ok: true,
      });
      expect(supportsVideoInputMode(model, { firstFrame: false, lastFrame: false, references: true })).toEqual({
        ok: false,
        reason: `${model} does not support reference image input`,
      });
    }
  });

  test("marks Seedance models as first-frame, last-frame, and reference capable", () => {
    for (const model of ["bytedance/seedance-2.0-fast", "bytedance/seedance-2.0"]) {
      expect(getVideoModelCapabilities(model)).toEqual({
        textToVideo: true,
        frameImages: ["first_frame", "last_frame"],
        inputReferences: true,
        hasAudio: true,
        supportedDurationSeconds: null,
      });
    }
  });

  test("pins Veo duration support to the provider's discrete values", () => {
    expect(getVideoModelCapabilities("google/veo-3.1-lite").supportedDurationSeconds).toEqual([4, 6, 8]);
    expect(supportsVideoDuration("google/veo-3.1-lite", 4)).toEqual({ ok: true });
    expect(supportsVideoDuration("google/veo-3.1-lite", 5)).toEqual({
      ok: false,
      reason: "google/veo-3.1-lite supports clip durations of 4, 6, or 8 seconds; received 5",
    });
    expect(supportsVideoDuration("google/veo-3.1-fast", 6)).toEqual({ ok: true });
    expect(supportsVideoDuration("google/veo-3.1-fast", 8)).toEqual({ ok: true });
  });

  test("bounds explicit durations by the catalog envelope, not a hardcoded ceiling", () => {
    const [min, max] = VIDEO_DURATION_BOUNDS_SECONDS;
    expect(supportsVideoDuration("custom/video-model", max)).toEqual({ ok: true });
    expect(supportsVideoDuration("custom/video-model", max + 1)).toEqual({
      ok: false,
      reason: `video clip duration must be an integer between ${min} and ${max} seconds; received ${max + 1}`,
    });
    expect(supportsVideoDuration("custom/video-model", min - 1)).toEqual({
      ok: false,
      reason: `video clip duration must be an integer between ${min} and ${max} seconds; received ${min - 1}`,
    });
  });

  test("keeps unspecified durations provider-defaulted and rejects malformed explicit durations", () => {
    expect(supportsVideoDuration("google/veo-3.1-lite", undefined)).toEqual({ ok: true });
    expect(supportsVideoDuration("custom/video-model", 5)).toEqual({ ok: true });
    expect(supportsVideoDuration("custom/video-model", 5.5)).toEqual({
      ok: false,
      reason: "video clip duration must be an integer between 2 and 30 seconds; received 5.5",
    });
  });

  test("rejects unsupported model/input combinations before provider submission", () => {
    expect(
      supportsVideoInputMode("bytedance/seedance-2.0", { firstFrame: true, lastFrame: true, references: true }),
    ).toEqual({ ok: true });
    expect(
      supportsVideoInputMode("google/veo-3.1-lite", { firstFrame: false, lastFrame: false, references: true }),
    ).toEqual({
      ok: false,
      reason: "google/veo-3.1-lite does not support reference image input",
    });
  });
});
