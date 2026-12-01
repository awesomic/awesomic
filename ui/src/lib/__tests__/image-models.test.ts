import { describe, expect, it } from "bun:test";
import {
  DEFAULT_IMAGE_MODEL_ID,
  getImageModel,
  IMAGE_MODEL_IDS,
  IMAGE_MODEL_OPTIONS,
  normalizeImageModelId,
} from "../image-models";

const imageOption = (id: string) => IMAGE_MODEL_OPTIONS.find((option) => option.id === id);

describe("image-models", () => {
  it("normalizes unknown image models to the default", () => {
    expect(DEFAULT_IMAGE_MODEL_ID).toBe("google/gemini-3.1-flash-image");
    expect(normalizeImageModelId("missing/model")).toBe("google/gemini-3.1-flash-image");
  });

  it("keeps a saved Nano Banana 2.1 preference instead of resetting it to the default", () => {
    expect(normalizeImageModelId("google/gemini-nano-banana-2.1")).toBe("google/gemini-nano-banana-2.1");
  });

  it("resolves every catalog id through the lookup helpers", () => {
    for (const id of IMAGE_MODEL_IDS) {
      expect(getImageModel(id).id).toBe(id);
      expect(imageOption(id)?.id).toBe(id);
      expect(normalizeImageModelId(id)).toBe(id);
    }
  });

  it("normalizes deprecated image models to their curated replacements", () => {
    const replacements: Readonly<Record<string, string>> = {
      "openai/gpt-5.4-image-2": "openai/gpt-5-image",
      "black-forest-labs/flux.2-pro": "black-forest-labs/flux.2-max",
      "google/gemini-2.5-flash-image": "google/gemini-3.1-flash-image",
      "google/gemini-3.1-flash-image-preview": "google/gemini-3.1-flash-image",
      "google/gemini-3-pro-image-preview": "google/gemini-3-pro-image",
    };
    for (const [retired, replacement] of Object.entries(replacements)) {
      expect(normalizeImageModelId(retired)).toBe(replacement);
    }
  });

  it("keeps a stored Nano Banana Pro preference on the GA slug instead of resetting to the default", () => {
    expect(normalizeImageModelId("google/gemini-3-pro-image-preview")).not.toBe(DEFAULT_IMAGE_MODEL_ID);
  });

  it("includes ChatGPT Images, Nano Banana, FLUX, and Seedream options", () => {
    expect(imageOption("openai/gpt-5-image")?.label).toBe("ChatGPT Images");
    expect(imageOption("openai/gpt-5-image")?.brand).toBe("openai");
    expect(imageOption("google/gemini-3.1-flash-image")?.label).toBe("Nano Banana 2");
    expect(imageOption("google/gemini-3.1-flash-image")?.brand).toBe("google");
    expect(imageOption("google/gemini-3.1-flash-lite-image")?.label).toBe("Nano Banana 2 Lite");
    expect(imageOption("google/gemini-3.1-flash-lite-image")?.supportsEdit).toBe(true);
    expect(imageOption("black-forest-labs/flux.2-max")?.label).toBe("FLUX.2 Max");
    expect(imageOption("black-forest-labs/flux.2-max")?.supportsEdit).toBe(false);
    expect(imageOption("bytedance-seed/seedream-4.5")?.label).toBe("Seedream 4.5");
    expect(imageOption("bytedance-seed/seedream-4.5")?.brand).toBe("bytedance-seed");
    expect(imageOption("bytedance-seed/seedream-4.5")?.supportsEdit).toBe(true);
  });

  it("adds Nano Banana 2.1 and Seedream 5.0 Flash as edit options and FLUX 3 Image as generate-only", () => {
    expect(imageOption("google/gemini-nano-banana-2.1")).toMatchObject({
      label: "Nano Banana 2.1",
      brand: "google",
      supportsEdit: true,
    });
    expect(imageOption("black-forest-labs/flux-3-image")).toMatchObject({
      label: "FLUX 3 Image",
      brand: "black-forest-labs",
      supportsEdit: false,
    });
    expect(imageOption("bytedance-seed/seedream-5-0-flash")).toMatchObject({
      label: "Seedream 5.0 Flash",
      brand: "bytedance-seed",
      supportsEdit: true,
    });
  });

  it("only exposes OpenRouter image-output models", () => {
    expect(IMAGE_MODEL_OPTIONS.map((model) => model.id)).toEqual([
      "google/gemini-3.1-flash-image",
      "google/gemini-nano-banana-2.1",
      "google/gemini-3-pro-image",
      "google/gemini-3.1-flash-lite-image",
      "openai/gpt-image-2.5-sunburst",
      "openai/gpt-image-2.5-flare",
      "openai/gpt-5-image",
      "openai/gpt-5-image-mini",
      "black-forest-labs/flux-3-image",
      "black-forest-labs/flux.2-max",
      "black-forest-labs/flux.2-klein-4b",
      "bytedance-seed/seedream-5-0-flash",
      "bytedance-seed/seedream-4.5",
    ]);
  });
});
