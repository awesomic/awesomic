import { describe, expect, test } from "bun:test";
import { buildVideoRequestBody } from "../../tools/imagegen/openrouter-video-client.ts";
import {
  buildConstructionShotVideoParams,
  CONSTRUCTION_STORYBOARD,
  estimateOpenRouterVideoCostUsd,
  makeConstructionHarnessManualChecklist,
  makeConstructionHarnessReport,
} from "../construction-storyboard.ts";

describe("construction video storyboard", () => {
  test("defines a four-shot vertical construction transformation", () => {
    expect(CONSTRUCTION_STORYBOARD).toHaveLength(4);
    expect(CONSTRUCTION_STORYBOARD.map((shot) => shot.phase)).toEqual([
      "empty_lot",
      "foundation_framing",
      "exterior_landscape",
      "finished_reveal",
    ]);

    for (const shot of CONSTRUCTION_STORYBOARD) {
      expect(shot.aspectRatio).toBe("9:16");
      expect(shot.width).toBe(1080);
      expect(shot.height).toBe(1920);
      expect(shot.prompt).toContain("construction");
      expect(shot.transitionGuidance.length).toBeGreaterThan(20);
      expect(shot.keyframePromptIdeas.firstFrame).toContain("vertical");
      expect(shot.keyframePromptIdeas.lastFrame).toContain("vertical");
    }
  });

  test("drops asset inputs the selected model cannot accept", () => {
    const shot = CONSTRUCTION_STORYBOARD[0];
    if (!shot) throw new Error("expected first construction shot");

    const params = buildConstructionShotVideoParams(shot, {
      model: "google/veo-3.1-lite",
      assetUrls: {
        firstFrameUrl: "https://assets.example/start.png",
        lastFrameUrl: "https://assets.example/end.png",
        inputReferenceUrls: ["https://assets.example/materials.png"],
      },
    });

    expect(params.mode).toBe("rich_inputs");
    expect(params.videoParams).toEqual({
      prompt: shot.prompt,
      seconds: shot.seconds,
      size: "1080x1920",
      firstFrameUrl: "https://assets.example/start.png",
      lastFrameUrl: "https://assets.example/end.png",
    });
    expect(params.inputPlan.inputReferences).toEqual([]);

    expect(buildVideoRequestBody(params.videoParams, { model: "google/veo-3.1-lite" })).not.toHaveProperty(
      "input_references",
    );
  });

  test("builds first-frame, last-frame, and input_references plan for Seedance-capable models", () => {
    const shot = CONSTRUCTION_STORYBOARD[3];
    if (!shot) throw new Error("expected final construction shot");

    const params = buildConstructionShotVideoParams(shot, {
      model: "bytedance/seedance-2.0-fast",
      assetUrls: {
        firstFrameUrl: "https://assets.example/rough-yard.png",
        lastFrameUrl: "https://assets.example/finished-home.png",
        inputReferenceUrls: ["https://assets.example/materials.png", "https://assets.example/lighting.png"],
      },
    });

    expect(params.mode).toBe("rich_inputs");
    expect(params.videoParams).toMatchObject({
      prompt: shot.prompt,
      seconds: shot.seconds,
      size: "1080x1920",
      firstFrameUrl: "https://assets.example/rough-yard.png",
      lastFrameUrl: "https://assets.example/finished-home.png",
      referenceImageUrls: ["https://assets.example/materials.png", "https://assets.example/lighting.png"],
    });
    expect(params.inputPlan.inputReferences).toHaveLength(2);

    const body = buildVideoRequestBody(params.videoParams, { model: "bytedance/seedance-2.0-fast" });
    expect(body.frame_images).toEqual([
      {
        frame_type: "first_frame",
        type: "image_url",
        image_url: { url: "https://assets.example/rough-yard.png" },
      },
      {
        frame_type: "last_frame",
        type: "image_url",
        image_url: { url: "https://assets.example/finished-home.png" },
      },
    ]);
    expect(body.input_references).toEqual([
      { type: "image_url", image_url: { url: "https://assets.example/materials.png" } },
      { type: "image_url", image_url: { url: "https://assets.example/lighting.png" } },
    ]);
    expect(body).not.toHaveProperty("reference_images");
  });

  test("estimates OpenRouter video token cost from dimensions and duration", () => {
    const cost = estimateOpenRouterVideoCostUsd({
      width: 1080,
      height: 1920,
      seconds: 5,
      dollarsPerMillionTokens: 7,
    });

    expect(cost).toBeGreaterThan(1.6);
    expect(cost).toBeLessThan(1.8);
  });

  test("dry-run report defaults to no live calls and includes payload shapes", () => {
    const report = makeConstructionHarnessReport({ model: "bytedance/seedance-2.0-fast", live: false });

    expect(report.live).toBe(false);
    expect(report.model).toBe("bytedance/seedance-2.0-fast");
    expect(report.shots).toHaveLength(4);
    expect(report.shots[0]?.mode).toBe("rich_inputs");
    expect(report.shots[0]?.payloadShape).toMatchObject({
      model: "bytedance/seedance-2.0-fast",
      aspect_ratio: "9:16",
      resolution: "720p",
    });
    expect(report.shots[0]?.payloadShape).toHaveProperty("input_references");
    expect(JSON.stringify(report)).not.toContain("OPENROUTER_API_KEY");
  });

  test("live reports can avoid placeholder assets unless real asset urls are supplied", () => {
    const report = makeConstructionHarnessReport({
      model: "bytedance/seedance-2.0-fast",
      live: true,
      usePlaceholderAssets: false,
    });

    expect(report.live).toBe(true);
    expect(report.shots[0]?.mode).toBe("prompt_only");
    expect(report.shots[0]?.payloadShape).not.toHaveProperty("frame_images");
    expect(report.shots[0]?.payloadShape).not.toHaveProperty("input_references");
    expect(JSON.stringify(report)).not.toContain("example.invalid");
  });

  test("manual checklist separates prompt wiring checks from model-quality checks", () => {
    const checklist = makeConstructionHarnessManualChecklist();

    expect(checklist).toHaveLength(CONSTRUCTION_STORYBOARD.length);
    expect(checklist[0]).toMatchObject({
      phase: "empty_lot",
      title: "Empty Lot Hook",
      beforeGenerating: [
        "Connect first keyframe, last keyframe, and at least one reference image before running Seedance.",
        "Confirm the selected model supports first/last keyframes and reference images.",
      ],
      wiringChecks: [
        "The generated request includes frame_images for first_frame and last_frame.",
        "The generated request includes input_references, not reference_images.",
      ],
    });
    expect(checklist[0]?.qualityChecks.join(" ")).toContain("transition");
    expect(JSON.stringify(checklist)).not.toContain("OPENROUTER_API_KEY");
  });
});
