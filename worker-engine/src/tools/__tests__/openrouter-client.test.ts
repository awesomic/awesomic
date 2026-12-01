/**
 * Tests for the OpenRouter client module.
 * Uses mocked fetch to avoid real API calls.
 *
 * IG-001: Request shape selection (declared per-model modalities and body)
 * IG-002: Request body builders (aspect ratios, styles, provider-specific shapes)
 * IG-003: Retry logic (exponential backoff, attempt counting)
 * IG-004: Timeout handling (AbortController abort)
 * IG-005: Image data extraction (images array, content array, base64 string)
 * IG-006: editImage gating by declared edit support
 * IG-007: Config merging (defaults, partial config)
 */

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type { OpenRouterConfig, OpenRouterResponse } from "../imagegen/openrouter-client.ts";

const testConfig: OpenRouterConfig = {
  apiKey: "test-api-key",
  model: "google/gemini-3-pro-image",
  timeoutMs: 5_000,
  baseUrl: "https://openrouter.test/api/v1",
  initialDelayMs: 0,
};

const fluxConfig: OpenRouterConfig = {
  apiKey: "test-api-key",
  model: "black-forest-labs/flux.2-max",
  timeoutMs: 5_000,
  baseUrl: "https://openrouter.test/api/v1",
  initialDelayMs: 0,
};

function createMockResponse(
  imageContent: string,
  usage = { prompt_tokens: 100, completion_tokens: 200, total_tokens: 300, cost: 0.042 },
): OpenRouterResponse {
  return {
    id: "gen-test-123",
    choices: [
      {
        message: {
          content: [
            {
              type: "image_url",
              image_url: {
                url: `data:image/png;base64,${imageContent}`,
              },
            },
          ],
        },
      },
    ],
    usage,
  };
}

/** Response using Gemini-style images[] array */
function createImagesArrayResponse(imageUrl: string): OpenRouterResponse {
  return {
    id: "gen-test-images",
    choices: [
      {
        message: {
          content: "",
          images: [{ type: "image_url", image_url: { url: imageUrl } }],
        },
      },
    ],
    usage: { prompt_tokens: 50, completion_tokens: 100, total_tokens: 150 },
  };
}

/** Response with base64 data URI embedded in text content string */
function createBase64StringResponse(base64: string): OpenRouterResponse {
  return {
    id: "gen-test-b64str",
    choices: [
      {
        message: {
          content: `Here is your image: data:image/png;base64,${base64} enjoy!`,
        },
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
  };
}

/** Response with pure base64 string (no data URI prefix) */
function createPureBase64Response(base64: string): OpenRouterResponse {
  return {
    id: "gen-test-pureb64",
    choices: [
      {
        message: {
          content: base64,
        },
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
  };
}

/** Response with base64 embedded in text part of array content */
function createTextPartBase64Response(base64: string): OpenRouterResponse {
  return {
    id: "gen-test-textpart",
    choices: [
      {
        message: {
          content: [
            {
              type: "text",
              text: `Generated: data:image/jpeg;base64,${base64}`,
            },
          ],
        },
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
  };
}

function successResponse(data: OpenRouterResponse): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

describe("openrouter-client", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  // =========================================================================
  // Existing tests
  // =========================================================================

  describe("generateImage", () => {
    test("calls OpenRouter API with correct parameters", async () => {
      const mockFetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = typeof url === "string" ? url : url.toString();
        expect(urlStr).toBe("https://openrouter.test/api/v1/chat/completions");
        expect(init?.method).toBe("POST");

        const headers = init?.headers as Record<string, string>;
        expect(headers.Authorization).toBe("Bearer test-api-key");
        expect(headers["Content-Type"]).toBe("application/json");

        const body = JSON.parse(init?.body as string) as Record<string, unknown>;
        expect(body.model).toBe("google/gemini-3-pro-image");

        const mockData = createMockResponse("iVBORw0KGgoAAAANSUhEUg==");
        return new Response(JSON.stringify(mockData), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      // Dynamic import to pick up the mocked fetch
      const { generateImage } = await import("../imagegen/openrouter-client.ts");

      const result = await generateImage(
        {
          prompt: "A beautiful sunset over mountains",
          aspect_ratio: "16:9",
          style: "photo",
        },
        testConfig,
      );

      expect(result.image_data).toContain("data:image/png;base64,");
      expect(result.model).toBe("google/gemini-3-pro-image");
      expect(result.usage.total_tokens).toBe(300);
      expect(result.cost_usd).toBe(0.042);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    test("handles API error responses", async () => {
      const mockFetch = mock(async () => {
        return new Response("Rate limit exceeded", { status: 429 });
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage } = await import("../imagegen/openrouter-client.ts");

      await expect(generateImage({ prompt: "test", aspect_ratio: "1:1" }, testConfig)).rejects.toThrow("rate limit");
    }, 30_000);

    test("handles non-image response", async () => {
      const mockFetch = mock(async () => {
        return new Response(
          JSON.stringify({
            id: "gen-test",
            choices: [
              {
                message: {
                  content: "I cannot generate images.",
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage } = await import("../imagegen/openrouter-client.ts");

      await expect(generateImage({ prompt: "test", aspect_ratio: "1:1" }, testConfig)).rejects.toThrow(
        "No image data found",
      );
    });

    test("handles 500 server error", async () => {
      const mockFetch = mock(async () => {
        return new Response("Internal server error", { status: 500 });
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage } = await import("../imagegen/openrouter-client.ts");

      await expect(generateImage({ prompt: "test", aspect_ratio: "1:1" }, testConfig)).rejects.toThrow(
        "OpenRouter API error (500)",
      );
    }, 30_000);

    test("an HTML error page is named in the error, not pasted into it", async () => {
      const page = "<!DOCTYPE html><html><head><title>Attention Required!</title></head><body>blocked</body></html>";
      globalThis.fetch = mock(
        async () => new Response(page, { status: 403, headers: { "content-type": "text/html; charset=UTF-8" } }),
      ) as unknown as typeof fetch;

      const { generateImage } = await import("../imagegen/openrouter-client.ts");

      await expect(generateImage({ prompt: "test", aspect_ratio: "1:1" }, testConfig)).rejects.toThrow(
        "OpenRouter API error (403): The service answered HTTP 403 with an HTML page (text/html; charset=UTF-8) instead of JSON.",
      );
    }, 30_000);

    // =====================================================================
    // Upstream refusal detection (regression 2026-05-04 —
    // the provider returned text-only refusals and the agent gave up entirely)
    // =====================================================================

    test("throws ImageModelRefusalError on upstream refusal", async () => {
      const refusal = "I cannot generate that image. Please use a substantially different prompt.";
      const mockFetch = mock(async () => {
        return new Response(
          JSON.stringify({
            id: "gen-test",
            choices: [{ message: { content: refusal } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage, ImageModelRefusalError } = await import("../imagegen/openrouter-client.ts");

      await expect(
        generateImage({ prompt: "Portrait of young child Calvin in hospital", aspect_ratio: "1:1" }, testConfig),
      ).rejects.toBeInstanceOf(ImageModelRefusalError);
    });

    test("ImageModelRefusalError carries hint and refusal excerpt", async () => {
      const refusal = "I'm unable to create that requested image. Please use generic descriptions.";
      const mockFetch = mock(async () => {
        return new Response(
          JSON.stringify({
            id: "gen-test",
            choices: [{ message: { content: refusal } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage, ImageModelRefusalError } = await import("../imagegen/openrouter-client.ts");

      try {
        await generateImage({ prompt: "Portrait of John Smith", aspect_ratio: "1:1" }, testConfig);
        throw new Error("expected refusal");
      } catch (e) {
        expect(e).toBeInstanceOf(ImageModelRefusalError);
        const err = e as InstanceType<typeof ImageModelRefusalError>;
        expect(err.kind).toBe("model_refusal");
        expect(err.refusalText).toContain("requested image");
        expect(err.hint).toMatch(/upstream image model refused/i);
      }
    });

    test("does NOT retry on refusal (deterministic given prompt)", async () => {
      const refusal = "I cannot generate that image. Please use a different request.";
      let callCount = 0;
      const mockFetch = mock(async () => {
        callCount += 1;
        return new Response(
          JSON.stringify({
            id: "gen-test",
            choices: [{ message: { content: refusal } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage } = await import("../imagegen/openrouter-client.ts");

      await expect(generateImage({ prompt: "test", aspect_ratio: "1:1" }, testConfig)).rejects.toThrow(
        /refused prompt/i,
      );
      expect(callCount).toBe(1); // exactly one call — no retries on refusal
    });

    test("refusal in array content (Gemini multi-part response)", async () => {
      const mockFetch = mock(async () => {
        return new Response(
          JSON.stringify({
            id: "gen-test",
            choices: [
              {
                message: {
                  content: [
                    { type: "text", text: "I won't be able to generate that — " },
                    { type: "text", text: "please use a different prompt." },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage, ImageModelRefusalError } = await import("../imagegen/openrouter-client.ts");

      await expect(generateImage({ prompt: "test", aspect_ratio: "1:1" }, testConfig)).rejects.toBeInstanceOf(
        ImageModelRefusalError,
      );
    });

    test("generic 'no image data' for non-refusal empty responses (no false positives)", async () => {
      const mockFetch = mock(async () => {
        return new Response(
          JSON.stringify({
            id: "gen-test",
            choices: [{ message: { content: "Image generated successfully but data is missing." } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage, ImageModelRefusalError } = await import("../imagegen/openrouter-client.ts");

      try {
        await generateImage({ prompt: "test", aspect_ratio: "1:1" }, testConfig);
        throw new Error("expected throw");
      } catch (e) {
        expect(e).not.toBeInstanceOf(ImageModelRefusalError);
        expect((e as Error).message).toContain("No image data found");
      }
    });

    test("does NOT misfire on server quota/auth body", async () => {
      // PR #332 informational #1: quota/auth bodies must stay retryable-ish
      // generic errors, not deterministic model refusals.
      const mockFetch = mock(async () => {
        return new Response(
          JSON.stringify({
            id: "gen-test",
            choices: [
              {
                message: {
                  content: "Error 403: access not allowed for this account — quota exceeded.",
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage, ImageModelRefusalError } = await import("../imagegen/openrouter-client.ts");

      try {
        await generateImage({ prompt: "test", aspect_ratio: "1:1" }, testConfig);
        throw new Error("expected throw");
      } catch (e) {
        // Generic error, not a model refusal — quota/auth bodies
        // shouldn't skip retries the same way model refusals do.
        expect(e).not.toBeInstanceOf(ImageModelRefusalError);
        expect((e as Error).message).toContain("No image data found");
      }
    });

    test("does not locally pre-screen child or medical prompts before calling provider", async () => {
      let callCount = 0;
      const mockFetch = mock(async () => {
        callCount += 1;
        return successResponse(createMockResponse("ok=="));
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage } = await import("../imagegen/openrouter-client.ts");

      await generateImage(
        { prompt: "Warm photo of a smiling child in a hospital with parent", aspect_ratio: "1:1" },
        testConfig,
      );
      expect(callCount).toBe(1);
    });

    test("generateImage never writes logs to stdout, preserving MCP stdio framing", async () => {
      const mockFetch = mock(async () => successResponse(createMockResponse("ok==")));
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const originalStdoutWrite = process.stdout.write.bind(process.stdout);
      const stdoutSpy = mock((_chunk: unknown) => true);
      process.stdout.write = stdoutSpy as unknown as typeof process.stdout.write;

      try {
        const { generateImage } = await import("../imagegen/openrouter-client.ts");
        await generateImage({ prompt: "Teddy bear on a sunlit windowsill", aspect_ratio: "1:1" }, testConfig);
        expect(stdoutSpy).toHaveBeenCalledTimes(0);
      } finally {
        process.stdout.write = originalStdoutWrite;
      }
    });

    test("does NOT misfire on existing test fixture 'I cannot generate images.'", async () => {
      // This is the exact body of an older test above — it must still
      // throw the generic error, not the refusal error, because it is a
      // generic capability statement rather than a refusal of this prompt.
      const mockFetch = mock(async () => {
        return new Response(
          JSON.stringify({
            id: "gen-test",
            choices: [{ message: { content: "I cannot generate images." } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage, ImageModelRefusalError } = await import("../imagegen/openrouter-client.ts");

      try {
        await generateImage({ prompt: "test", aspect_ratio: "1:1" }, testConfig);
        throw new Error("expected throw");
      } catch (e) {
        expect(e).not.toBeInstanceOf(ImageModelRefusalError);
        expect((e as Error).message).toContain("No image data found");
      }
    });
  });

  describe("editImage", () => {
    test("calls OpenRouter API with image URL and instruction", async () => {
      const mockFetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(init?.body as string) as {
          messages: Array<{
            content: Array<{ type: string; image_url?: { url: string } }>;
          }>;
        };
        const messages = body.messages;
        const content = messages[0]?.content;

        // Should contain both text and image_url parts
        expect(content?.some((c) => c.type === "text")).toBe(true);
        expect(content?.some((c) => c.type === "image_url")).toBe(true);

        const imageUrlPart = content?.find((c) => c.type === "image_url");
        expect(imageUrlPart?.image_url?.url).toBe("https://example.com/image.png");

        const mockData = createMockResponse("editedImageBase64==");
        return new Response(JSON.stringify(mockData), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { editImage } = await import("../imagegen/openrouter-client.ts");

      const result = await editImage(
        {
          image_url: "https://example.com/image.png",
          instruction: "Make the sky more blue",
        },
        testConfig,
      );

      expect(result.image_data).toBeDefined();
      expect(result.model).toBe("google/gemini-3-pro-image");
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
  });

  // =========================================================================
  // IG-001: Request shape selection — declared per model, never prefix-sniffed
  // =========================================================================

  describe("IG-001: Request shape selection", () => {
    test("uses the image_config body shape for models that declare it", async () => {
      let capturedBody: Record<string, unknown> | null = null;
      const mockFetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
        capturedBody = JSON.parse(init?.body as string);
        return successResponse(createMockResponse("fluxImage=="));
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage } = await import("../imagegen/openrouter-client.ts");
      await generateImage({ prompt: "A cat", aspect_ratio: "1:1" }, fluxConfig);

      // FLUX body has modalities and image_config, no nested content array
      expect(capturedBody).not.toBeNull();
      expect((capturedBody as any)?.modalities).toEqual(["image"]);
      expect((capturedBody as any)?.image_config).toEqual({ aspect_ratio: "1:1" });
      expect((capturedBody as any)?.model).toBe("black-forest-labs/flux.2-max");
    });

    test("uses the multimodal body shape for models that declare it", async () => {
      let capturedBody: Record<string, unknown> | null = null;
      const mockFetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
        capturedBody = JSON.parse(init?.body as string);
        return successResponse(createMockResponse("geminiImage=="));
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage } = await import("../imagegen/openrouter-client.ts");
      await generateImage({ prompt: "A cat", aspect_ratio: "1:1" }, testConfig);

      // Gemini/OpenAI body has messages with content array containing text part
      expect(capturedBody).not.toBeNull();
      expect((capturedBody as any)?.modalities).toEqual(["image", "text"]);
      expect((capturedBody as any)?.image_config).toBeUndefined();
      const messages = (capturedBody as any)?.messages as Array<{ content: unknown }>;
      expect(Array.isArray(messages[0]?.content)).toBe(true);
    });

    test("falls back to the image-only shape for a model outside the catalog", async () => {
      let capturedBody: Record<string, unknown> | null = null;
      const mockFetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
        capturedBody = JSON.parse(init?.body as string);
        return successResponse(createMockResponse("img=="));
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage } = await import("../imagegen/openrouter-client.ts");
      await generateImage({ prompt: "A cat", aspect_ratio: "1:1" }, { ...testConfig, model: "some-other/model-v1" });

      // Asking for text output a model cannot emit is a 404; image-only is not.
      expect((capturedBody as any)?.modalities).toEqual(["image"]);
      const messages = (capturedBody as any)?.messages as Array<{ content: unknown }>;
      expect(Array.isArray(messages[0]?.content)).toBe(true);
    });
  });

  // =========================================================================
  // IG-002: Request body builders — aspect ratios, styles for both providers
  // =========================================================================

  describe("IG-002: Request body builders", () => {
    test("Gemini: includes aspect ratio hint in prompt text", async () => {
      let capturedBody: Record<string, unknown> | null = null;
      const mockFetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
        capturedBody = JSON.parse(init?.body as string);
        return successResponse(createMockResponse("img=="));
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage } = await import("../imagegen/openrouter-client.ts");
      await generateImage({ prompt: "Mountains", aspect_ratio: "16:9", style: "photo" }, testConfig);

      const messages = (capturedBody as any)?.messages as Array<{ content: Array<{ text: string }> }>;
      const promptText = messages[0]?.content[0]?.text;
      expect(promptText).toContain("16:9");
      expect(promptText).toContain("widescreen landscape");
      expect(promptText).toContain("photorealistic");
    });

    test("Gemini: includes style hints for all style types", async () => {
      const styles = ["photo", "illustration", "3d", "flat"] as const;
      const expectedPhrases = ["photorealistic", "illustration/drawn", "3D rendered", "flat design"];

      for (let i = 0; i < styles.length; i++) {
        let capturedBody: Record<string, unknown> | null = null;
        const mockFetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
          capturedBody = JSON.parse(init?.body as string);
          return successResponse(createMockResponse("img=="));
        });
        globalThis.fetch = mockFetch as unknown as typeof fetch;

        const { generateImage } = await import("../imagegen/openrouter-client.ts");
        await generateImage({ prompt: "Test", aspect_ratio: "1:1", style: styles[i] }, testConfig);

        const messages = (capturedBody as any)?.messages as Array<{ content: Array<{ text: string }> }>;
        const promptText = messages[0]?.content[0]?.text;
        expect(promptText).toContain(expectedPhrases[i]!);
      }
    });

    test("Gemini: no style hint when style is undefined", async () => {
      let capturedBody: Record<string, unknown> | null = null;
      const mockFetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
        capturedBody = JSON.parse(init?.body as string);
        return successResponse(createMockResponse("img=="));
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage } = await import("../imagegen/openrouter-client.ts");
      await generateImage({ prompt: "Mountains", aspect_ratio: "1:1" }, testConfig);

      const messages = (capturedBody as any)?.messages as Array<{ content: Array<{ text: string }> }>;
      const promptText = messages[0]?.content[0]?.text;
      expect(promptText).toContain("square (1:1");
      // Should not contain any style text
      expect(promptText).not.toContain("photorealistic");
      expect(promptText).not.toContain("illustration");
    });

    test("FLUX: passes aspect_ratio in image_config, not in prompt", async () => {
      let capturedBody: Record<string, unknown> | null = null;
      const mockFetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
        capturedBody = JSON.parse(init?.body as string);
        return successResponse(createMockResponse("img=="));
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage } = await import("../imagegen/openrouter-client.ts");
      await generateImage({ prompt: "A dog", aspect_ratio: "9:16", style: "illustration" }, fluxConfig);

      expect((capturedBody as any)?.image_config).toEqual({ aspect_ratio: "9:16" });
      // FLUX sends raw prompt as string, not the buildGeneratePrompt output
      const messages = (capturedBody as any)?.messages as Array<{ content: string }>;
      expect(messages[0]?.content).toBe("A dog");
    });

    test("Gemini: various aspect ratios map to correct hint text", async () => {
      const cases: Array<[string, string]> = [
        ["4:3", "standard landscape"],
        ["2:3", "portrait (2:3"],
        ["21:9", "ultrawide"],
        ["3:4", "portrait (3:4"],
      ];

      for (const [ratio, expectedHint] of cases) {
        let capturedBody: Record<string, unknown> | null = null;
        const mockFetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
          capturedBody = JSON.parse(init?.body as string);
          return successResponse(createMockResponse("img=="));
        });
        globalThis.fetch = mockFetch as unknown as typeof fetch;

        const { generateImage } = await import("../imagegen/openrouter-client.ts");
        await generateImage({ prompt: "Test", aspect_ratio: ratio as any }, testConfig);

        const messages = (capturedBody as any)?.messages as Array<{ content: Array<{ text: string }> }>;
        const promptText = messages[0]?.content[0]?.text;
        expect(promptText).toContain(expectedHint);
      }
    });
  });

  // =========================================================================
  // IG-003: Retry logic — exponential backoff behavior
  // =========================================================================

  describe("IG-003: Retry logic", () => {
    test("retries on 500 errors up to MAX_RETRIES (1) then throws", async () => {
      let callCount = 0;
      const mockFetch = mock(async () => {
        callCount++;
        return new Response("Internal server error", { status: 500 });
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage } = await import("../imagegen/openrouter-client.ts");

      await expect(
        generateImage({ prompt: "test", aspect_ratio: "1:1" }, { ...testConfig, timeoutMs: 60_000 }),
      ).rejects.toThrow("OpenRouter API error (500)");

      // 1 initial + 1 retry = 2 total (was 3 before MAX_RETRIES tightened to 1)
      expect(callCount).toBe(2);
    }, 30_000);

    test("does NOT retry on 400 client errors", async () => {
      let callCount = 0;
      const mockFetch = mock(async () => {
        callCount++;
        return new Response("Bad request", { status: 400 });
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage } = await import("../imagegen/openrouter-client.ts");

      await expect(generateImage({ prompt: "test", aspect_ratio: "1:1" }, testConfig)).rejects.toThrow(
        "OpenRouter API error (400)",
      );

      // Should not retry — only 1 call
      expect(callCount).toBe(1);
    });

    test("succeeds on retry after initial 500 failure", async () => {
      let callCount = 0;
      const mockFetch = mock(async () => {
        callCount++;
        if (callCount === 1) {
          return new Response("Server error", { status: 500 });
        }
        return successResponse(createMockResponse("retrySuccess=="));
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage } = await import("../imagegen/openrouter-client.ts");
      const result = await generateImage({ prompt: "test", aspect_ratio: "1:1" }, { ...testConfig, timeoutMs: 60_000 });

      expect(callCount).toBe(2);
      expect(result.image_data).toContain("retrySuccess==");
    }, 30_000);

    test("retries on rate limit (429) errors", async () => {
      let callCount = 0;
      const mockFetch = mock(async () => {
        callCount++;
        if (callCount === 1) {
          return new Response("Rate limit exceeded", { status: 429 });
        }
        return successResponse(createMockResponse("afterRateLimit=="));
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage } = await import("../imagegen/openrouter-client.ts");
      const result = await generateImage({ prompt: "test", aspect_ratio: "1:1" }, { ...testConfig, timeoutMs: 60_000 });

      // MAX_RETRIES=1 → 1 initial + 1 retry = 2 total
      expect(callCount).toBe(2);
      expect(result.image_data).toContain("afterRateLimit==");
    }, 30_000);
  });

  // =========================================================================
  // IG-004: Timeout handling — AbortController abort
  // =========================================================================

  describe("IG-004: Timeout handling", () => {
    test("throws timeout error when request exceeds timeoutMs", async () => {
      const mockFetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
        // Wait longer than the timeout
        // Just enough longer than the 100 ms timeoutMs to give AbortController
        // time to fire, without burning the full 500 ms on each abort path.
        await new Promise((resolve) => setTimeout(resolve, 150));
        // Check if signal was aborted
        if (init?.signal?.aborted) {
          throw new DOMException("The operation was aborted", "AbortError");
        }
        return successResponse(createMockResponse("shouldNotReach=="));
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage } = await import("../imagegen/openrouter-client.ts");

      await expect(
        generateImage({ prompt: "test", aspect_ratio: "1:1" }, { ...testConfig, timeoutMs: 100 }),
      ).rejects.toThrow("timed out");
    }, 30_000);

    test("passes AbortSignal to fetch", async () => {
      let receivedSignal: AbortSignal | undefined;
      const mockFetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
        receivedSignal = init?.signal as AbortSignal | undefined;
        return successResponse(createMockResponse("img=="));
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage } = await import("../imagegen/openrouter-client.ts");
      await generateImage({ prompt: "test", aspect_ratio: "1:1" }, testConfig);

      expect(receivedSignal).toBeDefined();
      expect(receivedSignal).toBeInstanceOf(AbortSignal);
    });

    test("editImage also throws timeout error", async () => {
      const mockFetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
        // Just enough longer than the 100 ms timeoutMs to give AbortController
        // time to fire, without burning the full 500 ms on each abort path.
        await new Promise((resolve) => setTimeout(resolve, 150));
        if (init?.signal?.aborted) {
          throw new DOMException("The operation was aborted", "AbortError");
        }
        return successResponse(createMockResponse("shouldNotReach=="));
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { editImage } = await import("../imagegen/openrouter-client.ts");

      await expect(
        editImage({ image_url: "https://example.com/img.png", instruction: "edit" }, { ...testConfig, timeoutMs: 100 }),
      ).rejects.toThrow("timed out");
    }, 30_000);
  });

  // =========================================================================
  // IG-005: Image data extraction — various response formats
  // =========================================================================

  describe("IG-005: Image data extraction", () => {
    test("extracts from message.images[] array (Gemini format)", async () => {
      const imageUrl = "data:image/png;base64,geminiImageData==";
      const mockFetch = mock(async () => {
        return successResponse(createImagesArrayResponse(imageUrl));
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage } = await import("../imagegen/openrouter-client.ts");
      const result = await generateImage({ prompt: "test", aspect_ratio: "1:1" }, testConfig);

      expect(result.image_data).toBe(imageUrl);
    });

    test("extracts from content array with image_url type", async () => {
      const mockFetch = mock(async () => {
        return successResponse(createMockResponse("contentArrayImage=="));
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage } = await import("../imagegen/openrouter-client.ts");
      const result = await generateImage({ prompt: "test", aspect_ratio: "1:1" }, testConfig);

      expect(result.image_data).toBe("data:image/png;base64,contentArrayImage==");
    });

    test("extracts base64 data URI from string content", async () => {
      const mockFetch = mock(async () => {
        return successResponse(createBase64StringResponse("embeddedBase64Data=="));
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage } = await import("../imagegen/openrouter-client.ts");
      const result = await generateImage({ prompt: "test", aspect_ratio: "1:1" }, testConfig);

      expect(result.image_data).toBe("data:image/png;base64,embeddedBase64Data==");
    });

    test("extracts base64 from text part in content array", async () => {
      const mockFetch = mock(async () => {
        return successResponse(createTextPartBase64Response("textPartBase64=="));
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage } = await import("../imagegen/openrouter-client.ts");
      const result = await generateImage({ prompt: "test", aspect_ratio: "1:1" }, testConfig);

      expect(result.image_data).toBe("data:image/jpeg;base64,textPartBase64==");
    });

    test("wraps pure base64 string with data URI prefix", async () => {
      // Pure base64 >= 100 chars
      const pureBase64 = "A".repeat(200);
      const mockFetch = mock(async () => {
        return successResponse(createPureBase64Response(pureBase64));
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage } = await import("../imagegen/openrouter-client.ts");
      const result = await generateImage({ prompt: "test", aspect_ratio: "1:1" }, testConfig);

      expect(result.image_data).toBe(`data:image/png;base64,${pureBase64}`);
    });

    test("throws when response has no choices", async () => {
      const mockFetch = mock(async () => {
        return successResponse({
          id: "gen-test",
          choices: [],
        });
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage } = await import("../imagegen/openrouter-client.ts");

      await expect(generateImage({ prompt: "test", aspect_ratio: "1:1" }, testConfig)).rejects.toThrow(
        "No choices in OpenRouter response",
      );
    });

    test("returns default usage and undefined cost when response has no usage field", async () => {
      const noUsageResponse: OpenRouterResponse = {
        id: "gen-test",
        choices: [
          {
            message: {
              content: [{ type: "image_url", image_url: { url: "data:image/png;base64,abc==" } }],
            },
          },
        ],
      };
      const mockFetch = mock(async () => {
        return successResponse(noUsageResponse);
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage } = await import("../imagegen/openrouter-client.ts");
      const result = await generateImage({ prompt: "test", aspect_ratio: "1:1" }, testConfig);

      expect(result.usage).toEqual({
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
      });
      expect(result.cost_usd).toBeUndefined();
    });
  });

  // =========================================================================
  // IG-006: editImage gating by declared edit support
  // =========================================================================

  describe("IG-006: editImage gating by declared edit support", () => {
    test("throws before any request when the model declares no edit support", async () => {
      const mockFetch = mock(async () => {
        return successResponse(createMockResponse("shouldNotReach=="));
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { editImage } = await import("../imagegen/openrouter-client.ts");

      await expect(
        editImage({ image_url: "https://example.com/img.png", instruction: "edit it" }, fluxConfig),
      ).rejects.toThrow("Image editing is not supported by black-forest-labs/flux.2-max");

      // Fetch should never be called
      expect(mockFetch).toHaveBeenCalledTimes(0);
    });

    test("editImage works with Gemini model (not rejected)", async () => {
      const mockFetch = mock(async () => {
        return successResponse(createMockResponse("editedImg=="));
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { editImage } = await import("../imagegen/openrouter-client.ts");
      const result = await editImage({ image_url: "https://example.com/img.png", instruction: "brighten" }, testConfig);

      expect(result.image_data).toContain("editedImg==");
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    test("both catalog FLUX models are rejected", async () => {
      const { editImage } = await import("../imagegen/openrouter-client.ts");

      for (const model of ["black-forest-labs/flux.2-max", "black-forest-labs/flux.2-klein-4b"]) {
        await expect(
          editImage({ image_url: "https://example.com/img.png", instruction: "edit" }, { ...testConfig, model }),
        ).rejects.toThrow("Image editing is not supported");
      }
    });

    test("a model outside the catalog is allowed through so a new edit-capable id is not dead on arrival", async () => {
      const mockFetch = mock(async () => successResponse(createMockResponse("editedImg==")));
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { editImage } = await import("../imagegen/openrouter-client.ts");
      const result = await editImage(
        { image_url: "https://example.com/img.png", instruction: "edit" },
        { ...testConfig, model: "some-vendor/brand-new-image-v9" },
      );

      expect(result.image_data).toContain("editedImg==");
    });
  });

  // =========================================================================
  // IG-007: Config merging — default overrides, partial config
  // =========================================================================

  describe("IG-007: Config merging", () => {
    test("mergedConfig uses spread: config values take precedence over defaults", async () => {
      let capturedBody: Record<string, unknown> | null = null;
      let capturedUrl: string | null = null;
      const mockFetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
        capturedUrl = typeof url === "string" ? url : url.toString();
        capturedBody = JSON.parse(init?.body as string);
        return successResponse(createMockResponse("img=="));
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage } = await import("../imagegen/openrouter-client.ts");
      // DEFAULT_CONFIG supplies the default model + baseUrl; explicit values must win.
      // Providing explicit values should override
      await generateImage(
        { prompt: "test", aspect_ratio: "1:1" },
        { apiKey: "key", model: "google/gemini-flash", timeoutMs: 5_000, baseUrl: "https://custom.test/v1" },
      );

      expect((capturedBody as any)?.model).toBe("google/gemini-flash");
      expect(capturedUrl!).toBe("https://custom.test/v1/chat/completions");
    });

    test("config values override defaults", async () => {
      let capturedUrl: string | null = null;
      let capturedBody: Record<string, unknown> | null = null;
      const mockFetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
        capturedUrl = typeof url === "string" ? url : url.toString();
        capturedBody = JSON.parse(init?.body as string);
        return successResponse(createMockResponse("img=="));
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage } = await import("../imagegen/openrouter-client.ts");
      await generateImage(
        { prompt: "test", aspect_ratio: "1:1" },
        {
          apiKey: "custom-key",
          model: "custom/model-v2",
          timeoutMs: 99_000,
          baseUrl: "https://custom.api/v2",
        },
      );

      expect(capturedUrl!).toBe("https://custom.api/v2/chat/completions");
      expect((capturedBody as any)?.model).toBe("custom/model-v2");
    });

    test("authorization header uses provided apiKey", async () => {
      let capturedHeaders: Record<string, string> | null = null;
      const mockFetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
        capturedHeaders = init?.headers as Record<string, string>;
        return successResponse(createMockResponse("img=="));
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage } = await import("../imagegen/openrouter-client.ts");
      await generateImage({ prompt: "test", aspect_ratio: "1:1" }, { ...testConfig, apiKey: "my-secret-key-123" });

      expect((capturedHeaders as any)?.Authorization).toBe("Bearer my-secret-key-123");
    });
  });

  // =========================================================================
  // IG-008: Reference images — multimodal anchor input
  // =========================================================================

  describe("IG-008: Reference images", () => {
    test("Gemini: attaches reference_images as additional image_url parts", async () => {
      let capturedBody: Record<string, unknown> | null = null;
      const mockFetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
        capturedBody = JSON.parse(init?.body as string);
        return successResponse(createMockResponse("img=="));
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage } = await import("../imagegen/openrouter-client.ts");
      await generateImage(
        {
          prompt: "Hero shot",
          aspect_ratio: "16:9",
          reference_images: ["https://example.com/brand-ad.png", "data:image/png;base64,abc=="],
        },
        testConfig,
      );

      const messages = (capturedBody as any)?.messages as Array<{
        content: Array<{ type: string; text?: string; image_url?: { url: string } }>;
      }>;
      const content = messages[0]?.content ?? [];
      const textParts = content.filter((c) => c.type === "text");
      const imageParts = content.filter((c) => c.type === "image_url");

      expect(textParts).toHaveLength(1);
      expect(textParts[0]?.text).toContain("reference image");
      expect(imageParts).toHaveLength(2);
      expect(imageParts[0]?.image_url?.url).toBe("https://example.com/brand-ad.png");
      expect(imageParts[1]?.image_url?.url).toBe("data:image/png;base64,abc==");
    });

    test("Gemini: prompt does not mention reference image when array is empty", async () => {
      let capturedBody: Record<string, unknown> | null = null;
      const mockFetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
        capturedBody = JSON.parse(init?.body as string);
        return successResponse(createMockResponse("img=="));
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage } = await import("../imagegen/openrouter-client.ts");
      await generateImage({ prompt: "Hero shot", aspect_ratio: "16:9", reference_images: [] }, testConfig);

      const messages = (capturedBody as any)?.messages as Array<{
        content: Array<{ type: string; text?: string }>;
      }>;
      const text = messages[0]?.content[0]?.text ?? "";
      expect(text).not.toContain("reference image");
    });

    test("Gemini: skips empty strings inside reference_images array", async () => {
      let capturedBody: Record<string, unknown> | null = null;
      const mockFetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
        capturedBody = JSON.parse(init?.body as string);
        return successResponse(createMockResponse("img=="));
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage } = await import("../imagegen/openrouter-client.ts");
      await generateImage(
        { prompt: "x", aspect_ratio: "1:1", reference_images: ["", "https://valid.test/a.png", ""] },
        testConfig,
      );

      const messages = (capturedBody as any)?.messages as Array<{
        content: Array<{ type: string; image_url?: { url: string } }>;
      }>;
      const imageParts = messages[0]?.content.filter((c) => c.type === "image_url") ?? [];
      expect(imageParts).toHaveLength(1);
      expect(imageParts[0]?.image_url?.url).toBe("https://valid.test/a.png");
    });
  });

  // =========================================================================
  // IG-009: Size hint + ad-size aspect ratios
  // =========================================================================

  describe("IG-009: Size + ad-size aspect ratios", () => {
    test("Gemini: appends size hint to prompt text", async () => {
      let capturedBody: Record<string, unknown> | null = null;
      const mockFetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
        capturedBody = JSON.parse(init?.body as string);
        return successResponse(createMockResponse("img=="));
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage } = await import("../imagegen/openrouter-client.ts");
      await generateImage({ prompt: "Ad creative", aspect_ratio: "1:1", size: "1080x1080" }, testConfig);

      const messages = (capturedBody as any)?.messages as Array<{ content: Array<{ text?: string }> }>;
      const text = messages[0]?.content[0]?.text ?? "";
      expect(text).toContain("1080x1080");
      expect(text).toContain("target resolution");
    });

    test("FLUX: size goes into image_config.size, not the prompt", async () => {
      let capturedBody: Record<string, unknown> | null = null;
      const mockFetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
        capturedBody = JSON.parse(init?.body as string);
        return successResponse(createMockResponse("img=="));
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage } = await import("../imagegen/openrouter-client.ts");
      await generateImage({ prompt: "Ad", aspect_ratio: "1:1", size: "1024x1024" }, fluxConfig);

      expect((capturedBody as any)?.image_config).toEqual({ aspect_ratio: "1:1", size: "1024x1024" });
      // FLUX prompt stays raw — size is not appended there
      const messages = (capturedBody as any)?.messages as Array<{ content: string }>;
      expect(messages[0]?.content).toBe("Ad");
    });

    test("Gemini: 1.91:1 aspect ratio is recognized and hinted as FB/LinkedIn ad", async () => {
      let capturedBody: Record<string, unknown> | null = null;
      const mockFetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
        capturedBody = JSON.parse(init?.body as string);
        return successResponse(createMockResponse("img=="));
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage } = await import("../imagegen/openrouter-client.ts");
      await generateImage({ prompt: "FB ad", aspect_ratio: "1.91:1" }, testConfig);

      const messages = (capturedBody as any)?.messages as Array<{ content: Array<{ text?: string }> }>;
      const text = messages[0]?.content[0]?.text ?? "";
      expect(text).toContain("1.91:1");
      expect(text.toLowerCase()).toContain("fb/linkedin");
    });

    test("Gemini: 4:5 is hinted as IG portrait", async () => {
      let capturedBody: Record<string, unknown> | null = null;
      const mockFetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
        capturedBody = JSON.parse(init?.body as string);
        return successResponse(createMockResponse("img=="));
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { generateImage } = await import("../imagegen/openrouter-client.ts");
      await generateImage({ prompt: "IG portrait", aspect_ratio: "4:5" }, testConfig);

      const messages = (capturedBody as any)?.messages as Array<{ content: Array<{ text?: string }> }>;
      const text = messages[0]?.content[0]?.text ?? "";
      expect(text.toLowerCase()).toContain("ig portrait");
    });
  });

  // =========================================================================
  // IG-010: edit_image mask_url — alpha-mask inpainting
  // =========================================================================

  describe("IG-010: edit_image mask_url", () => {
    test("attaches mask_url as a third image_url part and tells the model to preserve unmasked", async () => {
      let capturedBody: Record<string, unknown> | null = null;
      const mockFetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
        capturedBody = JSON.parse(init?.body as string);
        return successResponse(createMockResponse("edited=="));
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { editImage } = await import("../imagegen/openrouter-client.ts");
      await editImage(
        {
          image_url: "https://example.com/src.png",
          instruction: "swap product",
          mask_url: "data:image/png;base64,maskdata==",
        },
        testConfig,
      );

      const messages = (capturedBody as any)?.messages as Array<{
        content: Array<{ type: string; text?: string; image_url?: { url: string } }>;
      }>;
      const content = messages[0]?.content ?? [];
      const imageParts = content.filter((c) => c.type === "image_url");
      const textPart = content.find((c) => c.type === "text");

      expect(imageParts).toHaveLength(2);
      expect(imageParts[0]?.image_url?.url).toBe("https://example.com/src.png");
      expect(imageParts[1]?.image_url?.url).toBe("data:image/png;base64,maskdata==");
      expect(textPart?.text).toContain("alpha mask");
      expect(textPart?.text).toContain("byte-identical");
    });

    test("no mask: edit body has exactly one image_url part and no mask hint", async () => {
      let capturedBody: Record<string, unknown> | null = null;
      const mockFetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
        capturedBody = JSON.parse(init?.body as string);
        return successResponse(createMockResponse("edited=="));
      });
      globalThis.fetch = mockFetch as unknown as typeof fetch;

      const { editImage } = await import("../imagegen/openrouter-client.ts");
      await editImage({ image_url: "https://example.com/src.png", instruction: "brighten" }, testConfig);

      const messages = (capturedBody as any)?.messages as Array<{
        content: Array<{ type: string; text?: string }>;
      }>;
      const content = messages[0]?.content ?? [];
      const imageParts = content.filter((c) => c.type === "image_url");
      const textPart = content.find((c) => c.type === "text");

      expect(imageParts).toHaveLength(1);
      expect(textPart?.text).not.toContain("alpha mask");
    });
  });
});
