import { afterEach, describe, expect, mock, test } from "bun:test";
import { imageToolErrorPayload } from "../../mcp-imagegen.ts";
import { resolveWireAspectRatio } from "../image-aspect-ratio.ts";
import { generateImage, IMAGE_MODEL_REQUEST_SPEC_IDS, resolveImageModelRequestSpec } from "../openrouter-client.ts";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const imagesApiResponse = {
  data: [{ b64_json: "iVBORw0KGgo=", media_type: "image/png" }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2, cost: 0.01 },
};
const chatImageResponse = {
  id: "gen-test",
  choices: [
    { message: { content: "", images: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] } },
  ],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2, cost: 0.01 },
};

function configFor(model: string) {
  return { model, apiKey: "test", baseUrl: "https://openrouter.ai/api/v1", timeoutMs: 1000, initialDelayMs: 0 };
}

function captureBodies(reply: unknown) {
  const bodies: Record<string, unknown>[] = [];
  const fetchSpy = mock(async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json(reply);
  });
  globalThis.fetch = fetchSpy as unknown as typeof fetch;
  return { bodies, fetchSpy };
}

describe("each image model's accepted aspect ratios come from its request spec", () => {
  test("a spec declares aspect ratios exactly when its body sends aspect_ratio as a field", () => {
    for (const id of IMAGE_MODEL_REQUEST_SPEC_IDS) {
      const spec = resolveImageModelRequestSpec(id);
      expect({ id, declares: spec.aspectRatios !== undefined }).toEqual({ id, declares: spec.body !== "multimodal" });
    }
  });

  test("GPT Image 2.5 takes OpenAI's list; 1.91:1 keeps its 16:9 substitute", () => {
    const spec = resolveImageModelRequestSpec("openai/gpt-image-2.5-sunburst");
    expect(resolveWireAspectRatio("openai/gpt-image-2.5-sunburst", spec, "3:4")).toBe("3:4");
    expect(resolveWireAspectRatio("openai/gpt-image-2.5-sunburst", spec, "1.91:1")).toBe("16:9");
    for (const ratio of ["4:5", "5:4"] as const) {
      expect(() => resolveWireAspectRatio("openai/gpt-image-2.5-sunburst", spec, ratio)).toThrow(
        `openai/gpt-image-2.5-sunburst does not accept aspect ratio ${ratio}. Supported aspect ratios: 1:1, 3:2, 2:3, 4:3, 3:4, 16:9, 9:16, 21:9.`,
      );
    }
  });

  test("FLUX takes 4:5 and 5:4 and sends 1.91:1 as 16:9", () => {
    for (const id of [
      "black-forest-labs/flux-3-image",
      "black-forest-labs/flux.2-max",
      "black-forest-labs/flux.2-klein-4b",
    ]) {
      const spec = resolveImageModelRequestSpec(id);
      expect(resolveWireAspectRatio(id, spec, "4:5")).toBe("4:5");
      expect(resolveWireAspectRatio(id, spec, "5:4")).toBe("5:4");
      expect(resolveWireAspectRatio(id, spec, "1.91:1")).toBe("16:9");
    }
  });

  test("a prompt-hint model passes any ratio through", () => {
    const spec = resolveImageModelRequestSpec("google/gemini-3.1-flash-image");
    expect(resolveWireAspectRatio("google/gemini-3.1-flash-image", spec, "1.91:1")).toBe("1.91:1");
    expect(resolveWireAspectRatio("google/gemini-3.1-flash-image", spec, "4:5")).toBe("4:5");
  });
});

// Production 29–30.10 (two sessions): OpenRouter 400 "No provider for
// openai/gpt-image-2.5-sunburst supports the requested parameter(s): aspect_ratio "4:5" ...
// OpenAI: aspect_ratio: not supported. Accepted: 1:1, 3:2, 2:3, 4:3, 3:4, 16:9, 9:16, 21:9, auto".
describe("generate_image never sends a ratio the model refuses", () => {
  for (const model of ["openai/gpt-image-2.5-sunburst", "openai/gpt-image-2.5-flare"]) {
    test(`${model} refuses 4:5 before any request, naming what it accepts`, async () => {
      const { fetchSpy } = captureBodies(imagesApiResponse);
      const failure = generateImage({ prompt: "an IG portrait ad", aspect_ratio: "4:5" }, configFor(model));
      await expect(failure).rejects.toThrow(`${model} does not accept aspect ratio 4:5`);
      expect(fetchSpy).toHaveBeenCalledTimes(0);
    });

    test(`${model} accepts 4:5 as a pixel size, which carries the shape without aspect_ratio`, async () => {
      const { bodies } = captureBodies(imagesApiResponse);
      await generateImage({ prompt: "an IG portrait ad", aspect_ratio: "4:5", size: "1088x1360" }, configFor(model));
      expect(bodies[0]?.size).toBe("1088x1360");
      expect("aspect_ratio" in (bodies[0] ?? {})).toBe(false);
    });
  }

  test("the refusal reaches the agent whole", async () => {
    captureBodies(imagesApiResponse);
    const error = await generateImage(
      { prompt: "an IG portrait ad", aspect_ratio: "4:5" },
      configFor("openai/gpt-image-2.5-sunburst"),
    ).catch((caught: unknown) => caught);
    const payload = imageToolErrorPayload(error instanceof Error ? error.message : "", ["an IG portrait ad"]);
    expect(payload.error).toBe(
      "openai/gpt-image-2.5-sunburst does not accept aspect ratio 4:5. Supported aspect ratios: 1:1, 3:2, 2:3, 4:3, 3:4, 16:9, 9:16, 21:9.",
    );
  });

  // Black Forest Labs answers image_config.aspect_ratio "1.91:1" with 400 "Invalid
  // image_config ... expected one of 1:1|2:3|3:2|3:4|4:3|4:5|5:4|9:16|16:9|21:9".
  test("FLUX.2 sends a 1.91:1 request as 16:9 in image_config", async () => {
    const { bodies } = captureBodies(chatImageResponse);
    await generateImage({ prompt: "a link ad", aspect_ratio: "1.91:1" }, configFor("black-forest-labs/flux.2-max"));
    expect(bodies[0]?.image_config).toEqual({ aspect_ratio: "16:9" });
  });

  test("FLUX 3 sends a 1.91:1 request as 16:9 on the Images API", async () => {
    const { bodies } = captureBodies(imagesApiResponse);
    await generateImage({ prompt: "a link ad", aspect_ratio: "1.91:1" }, configFor("black-forest-labs/flux-3-image"));
    expect(bodies[0]?.aspect_ratio).toBe("16:9");
  });
});
