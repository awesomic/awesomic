import { describe, expect, test } from "bun:test";
import {
  configuredOpenRouterImageModelIds,
  configuredOpenRouterVideoModelIds,
  IMAGE_GEN_MODEL_IDS,
  IMAGE_MODEL_ALIASES,
  IMAGE_MODEL_DIRECTIVE_MAX_INPUT_CHARS,
  IMAGE_MODEL_DIRECTIVE_MAX_MATCHES,
  IMAGE_MODEL_FAMILY_ALIASES,
  resolveImageModelDirective,
  resolveImageModelDirectives,
  resolveImageModelReference,
  scanImageModelDirectives,
} from "../model-catalog.ts";

const CURSOR_FREE_IMAGE_MODEL_ID = "google/gemini-3.1-flash-lite-image";

describe("OpenRouter media model catalog", () => {
  test("keeps operator-selected image and video defaults in their exact endpoint category", () => {
    const env = {
      IMAGE_GEN_MODEL: "vendor/custom-image",
      VIDEO_GEN_MODEL: "vendor/custom-video",
    };
    const imageIds = configuredOpenRouterImageModelIds(env);
    const videoIds = configuredOpenRouterVideoModelIds(env);
    expect(imageIds).toContain("vendor/custom-image");
    expect(imageIds).not.toContain("vendor/custom-video");
    expect(videoIds).toContain("vendor/custom-video");
    expect(videoIds).not.toContain("vendor/custom-image");
    expect(new Set(imageIds).size).toBe(imageIds.length);
    expect(new Set(videoIds).size).toBe(videoIds.length);
  });

  test("resolves every canonical image model id and representative family aliases", () => {
    for (const id of IMAGE_GEN_MODEL_IDS) expect(resolveImageModelReference(`Use ${id} exactly.`)).toBe(id);

    expect(resolveImageModelReference("Use Nano Banana 2 Lite for this image.")).toBe(CURSOR_FREE_IMAGE_MODEL_ID);
    expect(resolveImageModelReference("Use Nano Banana Pro for this image.")).toBe("google/gemini-3-pro-image");
    expect(resolveImageModelReference("Use GPT-5 Image Mini for this image.")).toBe("openai/gpt-5-image-mini");
    expect(resolveImageModelReference("Use ChatGPT Images for this image.")).toBe("openai/gpt-5-image");
    expect(resolveImageModelReference("Use FLUX.2 Klein for this image.")).toBe("black-forest-labs/flux.2-klein-4b");
    expect(resolveImageModelReference("Use Seedream 4.5 for this image.")).toBe("bytedance-seed/seedream-4.5");
  });

  test("tells each new model apart from the older sibling it sits next to", () => {
    expect(resolveImageModelReference("Use Nano Banana 2.1 for this image.")).toBe("google/gemini-nano-banana-2.1");
    expect(resolveImageModelReference("Use Nano Banana 2 for this image.")).toBe("google/gemini-3.1-flash-image");
    expect(resolveImageModelReference("Use FLUX 3 for this image.")).toBe("black-forest-labs/flux-3-image");
    expect(resolveImageModelReference("Use FLUX.2 Max for this image.")).toBe("black-forest-labs/flux.2-max");
    expect(resolveImageModelReference("Use Seedream 5.0 Flash for this image.")).toBe(
      "bytedance-seed/seedream-5-0-flash",
    );
    expect(resolveImageModelReference("Use Seedream for this image.")).toBe("bytedance-seed/seedream-4.5");
  });

  test("classifies every catalog id and alias as an image-specific directive", () => {
    for (const id of IMAGE_GEN_MODEL_IDS) {
      expect(resolveImageModelDirective(id)).toEqual({ modelId: id, establishesImageIntent: true });
      for (const alias of IMAGE_MODEL_ALIASES[id] ?? []) {
        expect(resolveImageModelDirective(alias)).toEqual({ modelId: id, establishesImageIntent: true });
      }
    }
  });

  test("classifies every provider family without promoting generic providers to image intent", () => {
    for (const family of IMAGE_MODEL_FAMILY_ALIASES) {
      expect(resolveImageModelDirective(family.reference)).toEqual({
        modelId: null,
        establishesImageIntent: family.establishesImageIntent,
      });
    }
  });

  test("does not invent a model from generic family or product prose", () => {
    expect(resolveImageModelReference("Use Gemini to review this TypeScript helper.")).toBeNull();
    expect(resolveImageModelReference("Refactor the image model catalog tests.")).toBeNull();
  });

  test("uses Unicode letter and number boundaries for exact aliases", () => {
    for (const value of [
      "请讨论Nano Banana Pro开发者社区",
      "éNano Banana Proé",
      "مNano Banana Proم",
      "９Nano Banana Pro９",
    ]) {
      expect(scanImageModelDirectives(value).matches).toEqual([]);
    }
    expect(scanImageModelDirectives("请讨论 Nano Banana Pro 开发者社区").matches).toHaveLength(1);
  });

  test("collects every independent model constraint without duplicating families inside exact aliases", () => {
    expect(resolveImageModelDirectives("Nano Banana 2 Lite")).toEqual([
      { modelId: CURSOR_FREE_IMAGE_MODEL_ID, establishesImageIntent: true },
    ]);

    for (const value of [
      `Use ${CURSOR_FREE_IMAGE_MODEL_ID}, then OpenAI for the image.`,
      `Use OpenAI, then ${CURSOR_FREE_IMAGE_MODEL_ID} for the image.`,
    ]) {
      expect(resolveImageModelDirectives(value)).toEqual(
        expect.arrayContaining([
          { modelId: CURSOR_FREE_IMAGE_MODEL_ID, establishesImageIntent: true },
          { modelId: null, establishesImageIntent: false },
        ]),
      );
    }

    expect(
      resolveImageModelDirectives(
        "Build a landing page, use Nano Banana 2 Lite for images, and use Flux 2 Max as the image provider.",
      ).map(({ modelId }) => modelId),
    ).toEqual([CURSOR_FREE_IMAGE_MODEL_ID, "black-forest-labs/flux.2-max"]);
    expect(
      resolveImageModelDirectives(
        "Build a landing page, use Flux 2 Max for images, use Nano Banana 2 Lite for images, and use GPT-5 Image Mini as the image provider.",
      ).map(({ modelId }) => modelId),
    ).toEqual(["black-forest-labs/flux.2-max", CURSOR_FREE_IMAGE_MODEL_ID, "openai/gpt-5-image-mini"]);

    for (const [prompt, expected] of [
      [
        "Build a landing page, Nano Banana 2 Lite is the image provider, and use Flux 2 Max as the image provider.",
        [CURSOR_FREE_IMAGE_MODEL_ID, "black-forest-labs/flux.2-max"],
      ],
      [
        "Use Nano Banana 2 Lite for images, and use Flux 2 Max as the image provider.",
        [CURSOR_FREE_IMAGE_MODEL_ID, "black-forest-labs/flux.2-max"],
      ],
      [
        "Use images from Nano Banana 2 Lite, and use Flux 2 Max as the image provider.",
        [CURSOR_FREE_IMAGE_MODEL_ID, "black-forest-labs/flux.2-max"],
      ],
      [
        "Use Nano Banana 2 Lite by default for images, and use Flux 2 Max as the image provider.",
        [CURSOR_FREE_IMAGE_MODEL_ID, "black-forest-labs/flux.2-max"],
      ],
      [
        "Nano Banana 2 Lite as the image provider, and use Flux 2 Max as the image provider.",
        [CURSOR_FREE_IMAGE_MODEL_ID, "black-forest-labs/flux.2-max"],
      ],
      [
        "Generate a Nano Banana 2 Lite image, and use Flux 2 Max as the image provider.",
        [CURSOR_FREE_IMAGE_MODEL_ID, "black-forest-labs/flux.2-max"],
      ],
      [
        "Nano Banana 2 Lite is the image provider, generate Flux 2 Max images, and use GPT-5 Image Mini as the image provider.",
        [CURSOR_FREE_IMAGE_MODEL_ID, "black-forest-labs/flux.2-max", "openai/gpt-5-image-mini"],
      ],
      [
        "Build a page about designers who say “hello”, and please use Nano Banana 2 Lite for images, and use Flux 2 Max as the image provider.",
        [CURSOR_FREE_IMAGE_MODEL_ID, "black-forest-labs/flux.2-max"],
      ],
      [
        "Build a landing page, the image provider should be Nano Banana 2 Lite, and use Flux 2 Max as the image provider.",
        [CURSOR_FREE_IMAGE_MODEL_ID, "black-forest-labs/flux.2-max"],
      ],
      [
        "Build a landing page, generate Nano Banana 2 Lite images, and use Flux 2 Max as the image provider.",
        [CURSOR_FREE_IMAGE_MODEL_ID, "black-forest-labs/flux.2-max"],
      ],
      [
        "Build a landing page, generate images from Nano Banana 2 Lite, and use Flux 2 Max as the image provider.",
        [CURSOR_FREE_IMAGE_MODEL_ID, "black-forest-labs/flux.2-max"],
      ],
      [
        "Build a landing page, Nano Banana 2 Lite is the image provider, generate images from Flux 2 Max, and use GPT-5 Image Mini as the image provider.",
        [CURSOR_FREE_IMAGE_MODEL_ID, "black-forest-labs/flux.2-max", "openai/gpt-5-image-mini"],
      ],
      [
        "Build a landing page, the image provider should be Flux 2 Max, generate Nano Banana 2 Lite images, and GPT-5 Image Mini is the image provider.",
        ["black-forest-labs/flux.2-max", CURSOR_FREE_IMAGE_MODEL_ID, "openai/gpt-5-image-mini"],
      ],
    ] as const) {
      expect(
        resolveImageModelDirectives(prompt).map(({ modelId }) => modelId),
        prompt,
      ).toEqual([...expected]);
    }
  });

  test("scans repeated exact aliases as ordered maximal occurrences", () => {
    const occurrenceCount = 4_096;
    const scan = scanImageModelDirectives(Array.from({ length: occurrenceCount }, () => "gpt 5 image").join(", "));

    expect(scan.matches).toHaveLength(occurrenceCount);
    expect(scan.matches.every((match) => match.modelId === "openai/gpt-5-image" && match.exact)).toBe(true);
    for (let index = 1; index < scan.matches.length; index += 1) {
      const previous = scan.matches[index - 1];
      const current = scan.matches[index];
      expect(previous && current ? previous.end < current.start : false).toBe(true);
    }
  });

  test("retains exact model-reference spans inside arbitrary comma prose", () => {
    const prompt =
      "Build a landing page, researchers report Nano Banana 2 Lite is the image provider, and use Flux 2 Max as the image provider.";
    const scan = scanImageModelDirectives(prompt);
    expect(scan.matches.map(({ modelId }) => modelId)).toEqual([
      CURSOR_FREE_IMAGE_MODEL_ID,
      "black-forest-labs/flux.2-max",
    ]);
    expect(scan.matches.map(({ start, end }) => prompt.slice(start, end))).toEqual([
      "Nano Banana 2 Lite",
      "Flux 2 Max",
    ]);
  });

  test("reports character and occurrence budget overflow at the owning boundary", () => {
    const atCharacterLimit = scanImageModelDirectives("x".repeat(IMAGE_MODEL_DIRECTIVE_MAX_INPUT_CHARS));
    const overCharacterLimit = scanImageModelDirectives("x".repeat(IMAGE_MODEL_DIRECTIVE_MAX_INPUT_CHARS + 1));
    const atOccurrenceLimit = scanImageModelDirectives(
      Array.from({ length: IMAGE_MODEL_DIRECTIVE_MAX_MATCHES }, () => "gpt 5 image").join(","),
    );
    const overOccurrenceLimit = scanImageModelDirectives(
      Array.from({ length: IMAGE_MODEL_DIRECTIVE_MAX_MATCHES + 1 }, () => "gpt 5 image").join(","),
    );

    expect(atCharacterLimit.exceededBudget).toBe(false);
    expect(overCharacterLimit).toEqual({ normalized: "", matches: [], exceededBudget: true });
    expect(atOccurrenceLimit.matches).toHaveLength(IMAGE_MODEL_DIRECTIVE_MAX_MATCHES);
    expect(atOccurrenceLimit.exceededBudget).toBe(false);
    expect(overOccurrenceLimit.exceededBudget).toBe(true);
  });

  test("counts retained overlapping aliases at the exported occurrence boundary", () => {
    const atBoundary = scanImageModelDirectives(
      Array.from({ length: IMAGE_MODEL_DIRECTIVE_MAX_MATCHES }, () => "gpt 5 image mini").join(","),
    );
    const overBoundary = scanImageModelDirectives(
      Array.from({ length: IMAGE_MODEL_DIRECTIVE_MAX_MATCHES + 1 }, () => "gpt 5 image mini").join(","),
    );

    expect(atBoundary.exceededBudget).toBe(false);
    expect(atBoundary.matches).toHaveLength(IMAGE_MODEL_DIRECTIVE_MAX_MATCHES);
    expect(atBoundary.matches.every((match) => match.modelId === "openai/gpt-5-image-mini")).toBe(true);
    expect(overBoundary).toEqual({ normalized: "", matches: [], exceededBudget: true });
  });
});
