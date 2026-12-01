import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { DEFAULT_IMAGE_GEN_MODEL } from "@/shared/config.ts";
import { IMAGE_GEN_MODEL_IDS } from "../../mcp-imagegen.ts";
import {
  DEFAULT_IMAGE_MODEL_REQUEST_SPEC,
  editImage,
  generateImage,
  IMAGE_EDIT_MODELS,
  IMAGE_MODEL_REQUEST_SPEC_IDS,
  type OpenRouterConfig,
  resolveImageModelRequestSpec,
} from "../openrouter-client.ts";

const CONFIG: OpenRouterConfig = {
  apiKey: "test-key-123",
  model: DEFAULT_IMAGE_GEN_MODEL,
  timeoutMs: 5_000,
  baseUrl: "https://openrouter.ai/api/v1",
  initialDelayMs: 0,
};

const IMAGE_DATA_URI = "data:image/png;base64,AAAA";

function imageResponse(usage: Record<string, unknown> | undefined): Record<string, unknown> {
  return {
    id: "gen-img-1",
    choices: [
      {
        message: {
          content: "",
          images: [{ type: "image_url", image_url: { url: IMAGE_DATA_URI } }],
        },
      },
    ],
    ...(usage ? { usage } : {}),
  };
}

let originalFetch: typeof globalThis.fetch;

beforeEach(() => {
  originalFetch = globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

test("generateImage uses the inline usage.cost and does not query /generation", async () => {
  const urls: string[] = [];
  globalThis.fetch = mock(async (url: string | URL | Request) => {
    const urlString = typeof url === "string" ? url : url.toString();
    urls.push(urlString);
    return jsonResponse(imageResponse({ prompt_tokens: 5, completion_tokens: 1, total_tokens: 6, cost: 0.039 }));
  }) as unknown as typeof globalThis.fetch;

  const result = await generateImage({ prompt: "a fox", aspect_ratio: "1:1" }, CONFIG);

  expect(result.cost_usd).toBe(0.039);
  expect(result.image_data).toBe(IMAGE_DATA_URI);
  expect(urls.some((u) => u.includes("/generation"))).toBe(false);
});

test("generateImage backfills cost from /generation when usage.cost is absent", async () => {
  globalThis.fetch = mock(async (url: string | URL | Request) => {
    const urlString = typeof url === "string" ? url : url.toString();
    if (urlString === "https://openrouter.ai/api/v1/chat/completions") {
      return jsonResponse(imageResponse({ prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 }));
    }
    if (urlString === "https://openrouter.ai/api/v1/generation?id=gen-img-1") {
      return jsonResponse({ data: { total_cost: 0.05, is_byok: false } });
    }
    return new Response("unexpected url", { status: 500 });
  }) as unknown as typeof globalThis.fetch;

  const result = await generateImage({ prompt: "a fox", aspect_ratio: "1:1" }, CONFIG);

  expect(result.cost_usd).toBe(0.05);
});

test("generateImage re-derives BYOK cost from /generation instead of the inline surcharge", async () => {
  globalThis.fetch = mock(async (url: string | URL | Request) => {
    const urlString = typeof url === "string" ? url : url.toString();
    if (urlString === "https://openrouter.ai/api/v1/chat/completions") {
      // Inline cost under BYOK is OpenRouter's surcharge only — must be ignored.
      return jsonResponse(
        imageResponse({ prompt_tokens: 5, completion_tokens: 1, total_tokens: 6, cost: 0.01, is_byok: true }),
      );
    }
    if (urlString === "https://openrouter.ai/api/v1/generation?id=gen-img-1") {
      return jsonResponse({ data: { total_cost: 0.01, upstream_inference_cost: 0.6, is_byok: true } });
    }
    return new Response("unexpected url", { status: 500 });
  }) as unknown as typeof globalThis.fetch;

  const result = await generateImage({ prompt: "a fox", aspect_ratio: "1:1" }, CONFIG);

  expect(result.cost_usd).toBeCloseTo(0.61, 10);
});

test("generateImage leaves cost undefined when both inline and lookup are unavailable", async () => {
  globalThis.fetch = mock(async (url: string | URL | Request) => {
    const urlString = typeof url === "string" ? url : url.toString();
    if (urlString === "https://openrouter.ai/api/v1/chat/completions") {
      return jsonResponse(imageResponse(undefined));
    }
    // Terminal (non-404) lookup error → helper gives up immediately, no flat guess here.
    return new Response("server error", { status: 500 });
  }) as unknown as typeof globalThis.fetch;

  const result = await generateImage({ prompt: "a fox", aspect_ratio: "1:1" }, CONFIG);

  expect(result.cost_usd).toBeUndefined();
});

// A provider error body can echo the request. The logged `error` of every
// image error line — per attempt, will-retry and final — drops the request's
// own prompt and image references, not only signed URLs and secrets.
async function loggedErrorLines(run: () => Promise<unknown>, echoedBody: string): Promise<string> {
  globalThis.fetch = mock(async () => new Response(echoedBody, { status: 500 })) as unknown as typeof globalThis.fetch;
  const consoleError = spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(run()).rejects.toThrow("OpenRouter API error (500)");
    return consoleError.mock.calls
      .map((call) => JSON.parse(String(call[0])) as { msg: string; error?: string })
      .filter((line) => line.error !== undefined)
      .map((line) => `${line.msg}: ${line.error}`)
      .join("\n");
  } finally {
    consoleError.mockRestore();
  }
}

test("generateImage logs a provider error without the echoed prompt or reference URL", async () => {
  const prompt = "a portrait of Jane Doe at her kitchen table";
  const reference = "https://cdn.example.com/brand/jane-doe.png";
  const logged = await loggedErrorLines(
    () => generateImage({ prompt, aspect_ratio: "1:1", reference_images: [reference] }, CONFIG),
    `upstream failed for prompt "${prompt}" with image ${reference}`,
  );

  expect(logged).toContain("Image generation attempt failed (will retry)");
  expect(logged).toContain("Image generation failed after retries");
  expect(logged).toContain("[request input]");
  expect(logged).not.toContain("Jane Doe");
  expect(logged).not.toContain("cdn.example.com");
});

test("editImage logs a provider error without the echoed instruction or source URL", async () => {
  const instruction = "replace the background with Jane Doe's house";
  const source = "https://cdn.example.com/uploads/jane-doe.png";
  const logged = await loggedErrorLines(
    () => editImage({ image_url: source, instruction }, CONFIG),
    `upstream failed for "${instruction}" on ${source}`,
  );

  expect(logged).toContain("Image edit attempt failed (will retry)");
  expect(logged).toContain("Image edit failed after retries");
  expect(logged).toContain("[request input]");
  expect(logged).not.toContain("Jane Doe");
  expect(logged).not.toContain("cdn.example.com");
});

test("generateImage names a 200 HTML page from the gateway instead of throwing a JSON parse error", async () => {
  globalThis.fetch = mock(
    async () =>
      new Response("<!DOCTYPE html><html><head><title>Sign in</title></head></html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      }),
  ) as unknown as typeof globalThis.fetch;

  const failure = await generateImage({ prompt: "a fox", aspect_ratio: "1:1" }, CONFIG).catch((error: Error) => error);

  expect(failure).toBeInstanceOf(Error);
  expect((failure as Error).message).toContain("HTTP 200 with an HTML page (text/html)");
  expect((failure as Error).message).not.toContain("<!DOCTYPE");
});

// ---------------------------------------------------------------------------
// Declared per-model request shapes
//
// OpenRouter validates `modalities` against the endpoints a model actually
// has: bytedance-seed/seedream-4.5 returns
//   404 {"error":{"message":"No endpoints found that support the requested
//        output modalities: image, text"}}
// for ["image","text"] and 200 with an image for ["image"]. The shape is a
// wire contract, so the values are pinned here.
// ---------------------------------------------------------------------------

test("catalog models declare the modalities their OpenRouter endpoints can emit", () => {
  const modalitiesById = Object.fromEntries(
    [
      "google/gemini-nano-banana-2.1",
      "google/gemini-3.1-flash-image",
      "google/gemini-3-pro-image",
      "google/gemini-3.1-flash-lite-image",
      "openai/gpt-5-image",
      "openai/gpt-5-image-mini",
      "black-forest-labs/flux.2-max",
      "black-forest-labs/flux.2-klein-4b",
      "black-forest-labs/flux-3-image",
      "bytedance-seed/seedream-4.5",
      "bytedance-seed/seedream-5-0-flash",
    ].map((id) => [id, resolveImageModelRequestSpec(id).modalities]),
  );

  expect(modalitiesById).toEqual({
    "google/gemini-nano-banana-2.1": ["image", "text"],
    "google/gemini-3.1-flash-image": ["image", "text"],
    "google/gemini-3-pro-image": ["image", "text"],
    "google/gemini-3.1-flash-lite-image": ["image", "text"],
    "openai/gpt-5-image": ["image", "text"],
    "openai/gpt-5-image-mini": ["image", "text"],
    "black-forest-labs/flux.2-max": ["image"],
    "black-forest-labs/flux.2-klein-4b": ["image"],
    "black-forest-labs/flux-3-image": ["image"],
    "bytedance-seed/seedream-4.5": ["image"],
    "bytedance-seed/seedream-5-0-flash": ["image"],
  });
});

test("deprecated Google preview aliases keep the shape of their GA replacements", () => {
  expect(resolveImageModelRequestSpec("google/gemini-3.1-flash-image-preview")).toEqual(
    resolveImageModelRequestSpec("google/gemini-3.1-flash-image"),
  );
  expect(resolveImageModelRequestSpec("google/gemini-3-pro-image-preview")).toEqual(
    resolveImageModelRequestSpec("google/gemini-3-pro-image"),
  );
});

test("every model the MCP tool advertises declares its own request shape", () => {
  // The agent-facing catalog and this registry are separate maps in separate
  // files. A model advertised without a spec silently takes the image-only
  // fallback, which strips text output from a multimodal model instead of
  // failing loudly.
  const missing = IMAGE_GEN_MODEL_IDS.filter((id) => !IMAGE_MODEL_REQUEST_SPEC_IDS.includes(id));
  expect(missing).toEqual([]);
});

test("an unlisted model falls back to image-only output, the shape more endpoints accept", () => {
  expect(resolveImageModelRequestSpec("some-vendor/brand-new-image-v9")).toEqual(DEFAULT_IMAGE_MODEL_REQUEST_SPEC);
  expect(DEFAULT_IMAGE_MODEL_REQUEST_SPEC.modalities).toEqual(["image"]);
});

test("generate sends image-only modalities for seedream instead of 404ing on image+text", async () => {
  let capturedBody: Record<string, unknown> | null = null;
  globalThis.fetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
    capturedBody = JSON.parse(init?.body as string);
    return jsonResponse(imageResponse({ prompt_tokens: 6, completion_tokens: 16384, total_tokens: 16390 }));
  }) as unknown as typeof globalThis.fetch;

  await generateImage({ prompt: "a fox", aspect_ratio: "1:1" }, { ...CONFIG, model: "bytedance-seed/seedream-4.5" });

  expect((capturedBody as any)?.modalities).toEqual(["image"]);
  // Seedream still takes multimodal parts — only the output modality differs.
  expect(Array.isArray((capturedBody as any)?.messages[0]?.content)).toBe(true);
  expect((capturedBody as any)?.image_config).toBeUndefined();
});

test("generate keeps image+text modalities for models whose endpoints emit text", async () => {
  let capturedBody: Record<string, unknown> | null = null;
  globalThis.fetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
    capturedBody = JSON.parse(init?.body as string);
    return jsonResponse(imageResponse(undefined));
  }) as unknown as typeof globalThis.fetch;

  await generateImage({ prompt: "a fox", aspect_ratio: "1:1" }, CONFIG);

  expect((capturedBody as any)?.modalities).toEqual(["image", "text"]);
});

// ---------------------------------------------------------------------------
// edit_image must not pay for the source image twice
//
// mcp-imagegen resolves a workspace-local path to a full data URI before
// calling editImage (local-image-resolver returns `data:<mime>;base64,<...>`),
// so interpolating image_url into the prompt billed the whole blob as prompt
// tokens on top of the attached image part.
// ---------------------------------------------------------------------------

test("edit prompt references the attached image instead of embedding its bytes", async () => {
  const sourceDataUri = `data:image/png;base64,${"A".repeat(4096)}`;
  let capturedBody: Record<string, unknown> | null = null;
  globalThis.fetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
    capturedBody = JSON.parse(init?.body as string);
    return jsonResponse(imageResponse(undefined));
  }) as unknown as typeof globalThis.fetch;

  await editImage({ image_url: sourceDataUri, instruction: "make the sky blue" }, CONFIG);

  const content = (capturedBody as any)?.messages[0]?.content as Array<{
    type: string;
    text?: string;
    image_url?: { url: string };
  }>;
  const promptText = content.find((part) => part.type === "text")?.text ?? "";

  expect(promptText).not.toContain("data:");
  expect(promptText).toContain("make the sky blue");
  expect(content.filter((part) => part.type === "image_url").map((part) => part.image_url?.url)).toEqual([
    sourceDataUri,
  ]);
});

test("edit body declares the target model's modalities so image output is not dropped", async () => {
  let capturedBody: Record<string, unknown> | null = null;
  globalThis.fetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
    capturedBody = JSON.parse(init?.body as string);
    return jsonResponse(imageResponse(undefined));
  }) as unknown as typeof globalThis.fetch;

  await editImage(
    { image_url: "https://example.com/a.png", instruction: "brighten" },
    { ...CONFIG, model: "bytedance-seed/seedream-4.5" },
  );

  expect((capturedBody as any)?.modalities).toEqual(["image"]);
});

// The model may be the one the user picked for the chat, so the refusal points
// at the edit-capable list and leaves the choice to the user instead of naming
// a substitute the agent would switch to.
test("edit is refused for models declared without edit support, without naming a substitute", async () => {
  const fetchSpy = mock(async () => jsonResponse(imageResponse(undefined)));
  globalThis.fetch = fetchSpy as unknown as typeof globalThis.fetch;

  const refusal = await editImage(
    { image_url: "https://example.com/a.png", instruction: "brighten" },
    { ...CONFIG, model: "black-forest-labs/flux.2-max" },
  ).catch((caught: unknown) => (caught instanceof Error ? caught.message : String(caught)));
  expect(refusal).toBe("Image editing is not supported by black-forest-labs/flux.2-max: it only generates images.");
  expect(refusal).not.toContain(DEFAULT_IMAGE_GEN_MODEL);
  expect(fetchSpy).toHaveBeenCalledTimes(0);
});

test("edit_image advertises the catalog models that can edit, and no FLUX", () => {
  const ids = IMAGE_EDIT_MODELS.map((entry) => entry.id);
  expect(ids).toContain("openai/gpt-image-2.5-sunburst");
  expect(ids).toContain("google/gemini-3.1-flash-image");
  expect(ids.filter((id) => id.startsWith("black-forest-labs/"))).toEqual([]);
});

// Only models that declare pixel-size rules get their size rewritten; a model
// that takes the size as a prompt hint or an unvalidated image_config field
// still receives exactly what the agent asked for.
test("generate leaves the requested size untouched for models without pixel-size rules", async () => {
  const bodies: Record<string, unknown>[] = [];
  globalThis.fetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return jsonResponse(imageResponse({ prompt_tokens: 1, completion_tokens: 1, total_tokens: 2, cost: 0.01 }));
  }) as unknown as typeof globalThis.fetch;

  const gemini = await generateImage(
    { prompt: "a hero", aspect_ratio: "16:9", size: "1920x1080" },
    { ...CONFIG, model: "google/gemini-3.1-flash-image" },
  );
  const flux = await generateImage(
    { prompt: "a hero", aspect_ratio: "16:9", size: "1920x1080" },
    { ...CONFIG, model: "black-forest-labs/flux.2-max" },
  );

  const geminiContent = (bodies[0]?.messages as Array<{ content: Array<{ text?: string }> }>)[0]?.content;
  expect(geminiContent?.[0]?.text).toContain("target resolution 1920x1080");
  expect(bodies[1]?.image_config).toEqual({ aspect_ratio: "16:9", size: "1920x1080" });
  expect(gemini.size_adjusted).toBeUndefined();
  expect(flux.size_adjusted).toBeUndefined();
});
