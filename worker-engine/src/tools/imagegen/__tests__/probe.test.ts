import { expect, test } from "bun:test";
import { DEFAULT_IMAGE_GEN_MODEL } from "@/shared/config.ts";
import { probeImageModel, resolveProbeEnforcement, runImageModelProbe } from "../probe.ts";

function whitespaceResponse(byteCount: number): Response {
  const body = " ".repeat(byteCount);
  return new Response(body, { status: 200, headers: { "Content-Type": "application/json" } });
}

function imageResponse(): Response {
  const body = JSON.stringify({
    id: "gen-test",
    choices: [
      {
        message: {
          content: null,
          images: [{ type: "image_url", image_url: { url: "data:image/png;base64,iVBOR" } }],
        },
      },
    ],
  });
  return new Response(body, { status: 200, headers: { "Content-Type": "application/json" } });
}

function jsonErrorResponse(): Response {
  const body = JSON.stringify({ error: { code: "model_not_found", message: "model x not available" } });
  return new Response(body, { status: 200 });
}

function noImagesResponse(): Response {
  const body = JSON.stringify({ id: "gen-test", choices: [{ message: { content: "I cannot generate images" } }] });
  return new Response(body, { status: 200 });
}

test("ok=true when model returns image bytes", async () => {
  const result = await probeImageModel({
    apiKey: "test",
    model: "google/gemini-3-pro-image",
    fetchImpl: async () => imageResponse(),
  });
  expect(result.ok).toBe(true);
  expect(result.model).toBe("google/gemini-3-pro-image");
});

test("ok=false when response is whitespace-only (gpt-5.4-image-2 failure mode)", async () => {
  const result = await probeImageModel({
    apiKey: "test",
    model: "openai/gpt-5.4-image-2",
    fetchImpl: async () => whitespaceResponse(3135),
  });
  expect(result.ok).toBe(false);
  expect(result.bytesReceived).toBe(3135);
  expect(result.reason).toContain("keep-alive whitespace");
});

test("ok=false when provider returns error in body", async () => {
  const result = await probeImageModel({
    apiKey: "test",
    model: "openai/non-existent",
    fetchImpl: async () => jsonErrorResponse(),
  });
  expect(result.ok).toBe(false);
  expect(result.reason).toContain("provider error");
});

test("ok=false when response has no images array", async () => {
  const result = await probeImageModel({
    apiKey: "test",
    model: "anthropic/claude-text-only",
    fetchImpl: async () => noImagesResponse(),
  });
  expect(result.ok).toBe(false);
  expect(result.reason).toContain("no image");
});

test("ok=false on HTTP 4xx", async () => {
  const result = await probeImageModel({
    apiKey: "test",
    model: "x",
    fetchImpl: async () => new Response("Unauthorized", { status: 401 }),
  });
  expect(result.ok).toBe(false);
  expect(result.reason).toContain("HTTP 401");
});

test("ok=false on timeout", async () => {
  const result = await probeImageModel({
    apiKey: "test",
    model: "x",
    timeoutMs: 50,
    fetchImpl: async (_url, init) => {
      await new Promise<void>((resolve, reject) => {
        const signal = init?.signal as AbortSignal | undefined;
        if (signal) {
          signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }
        setTimeout(resolve, 1000);
      });
      return imageResponse();
    },
  });
  expect(result.ok).toBe(false);
  expect(result.reason).toContain("timed out after 50ms");
});

test("runImageModelProbe skips probe when OPENROUTER_API_KEY is missing", async () => {
  const result = await runImageModelProbe({ IMAGE_GEN_MODEL: "google/gemini-3-pro-image" });
  expect(result.ok).toBe(true);
  expect(result.reason).toContain("skipped");
});

test("runImageModelProbe skips probe when SKIP_IMAGEGEN_PROBE=1", async () => {
  const result = await runImageModelProbe({
    SKIP_IMAGEGEN_PROBE: "1",
    OPENROUTER_API_KEY: "test",
    IMAGE_GEN_MODEL: "google/gemini-3-pro-image",
  });
  expect(result.ok).toBe(true);
  expect(result.reason).toContain("SKIP_IMAGEGEN_PROBE");
});

// ---------------------------------------------------------------------------
// Startup enforcement
//
// Production runs the probe for observability but must never let one transient
// OpenRouter blip stop the worker from booting; everywhere else a stale
// IMAGE_GEN_MODEL should block boot rather than surface 30 minutes later.
// ---------------------------------------------------------------------------

test("enforcement is warn_only in production and fail_fast everywhere else", () => {
  expect(resolveProbeEnforcement({ NODE_ENV: "production" })).toBe("warn_only");
  expect(resolveProbeEnforcement({ NODE_ENV: "development" })).toBe("fail_fast");
  expect(resolveProbeEnforcement({})).toBe("fail_fast");
});

test("runImageModelProbe still probes in production and reports a failure as warn_only", async () => {
  const result = await runImageModelProbe(
    {
      NODE_ENV: "production",
      OPENROUTER_API_KEY: "test",
      IMAGE_GEN_MODEL: "google/gemini-3-pro-image",
    },
    async () => jsonErrorResponse(),
  );

  expect(result.ok).toBe(false);
  expect(result.enforcement).toBe("warn_only");
});

test("runImageModelProbe blocks boot outside production", async () => {
  const result = await runImageModelProbe(
    { OPENROUTER_API_KEY: "test", IMAGE_GEN_MODEL: "google/gemini-3-pro-image" },
    async () => jsonErrorResponse(),
  );

  expect(result.ok).toBe(false);
  expect(result.enforcement).toBe("fail_fast");
});

test("runImageModelProbe gives fail-fast startup probes the local cold-start budget", async () => {
  let capturedTimeoutMs: number | undefined;
  const result = await runImageModelProbe(
    {
      NODE_ENV: "development",
      OPENROUTER_API_KEY: "test",
      IMAGE_GEN_MODEL: "google/gemini-3-pro-image",
    },
    undefined,
    async (options) => {
      capturedTimeoutMs = options.timeoutMs;
      return { ok: true, model: options.model, durationMs: 0, bytesReceived: 1 };
    },
  );

  expect(result.ok).toBe(true);
  expect(result.enforcement).toBe("fail_fast");
  expect(capturedTimeoutMs).toBe(45_000);
});

test("runImageModelProbe keeps warn-only production probes on the short budget", async () => {
  let capturedTimeoutMs: number | undefined;
  const result = await runImageModelProbe(
    {
      NODE_ENV: "production",
      OPENROUTER_API_KEY: "test",
      IMAGE_GEN_MODEL: "google/gemini-3-pro-image",
    },
    undefined,
    async (options) => {
      capturedTimeoutMs = options.timeoutMs;
      return { ok: true, model: options.model, durationMs: 0, bytesReceived: 1 };
    },
  );

  expect(result.ok).toBe(true);
  expect(result.enforcement).toBe("warn_only");
  expect(capturedTimeoutMs).toBe(10_000);
});

test("probe asks each model only for the modalities its endpoints can emit", async () => {
  const modalitiesFor = async (model: string) => {
    let captured: unknown;
    await probeImageModel({
      apiKey: "test",
      model,
      fetchImpl: async (_url, init) => {
        captured = (JSON.parse(init?.body as string) as { modalities: unknown }).modalities;
        return imageResponse();
      },
    });
    return captured;
  };

  expect(await modalitiesFor("bytedance-seed/seedream-4.5")).toEqual(["image"]);
  expect(await modalitiesFor("black-forest-labs/flux.2-max")).toEqual(["image"]);
  expect(await modalitiesFor("google/gemini-3.1-flash-image")).toEqual(["image", "text"]);
});

test("probe defaults to the configured image model", async () => {
  let captured: unknown;
  await runImageModelProbe({ OPENROUTER_API_KEY: "test" }, async (_url, init) => {
    captured = (JSON.parse(init?.body as string) as { model: unknown }).model;
    return imageResponse();
  });

  expect(captured).toBe(DEFAULT_IMAGE_GEN_MODEL);
});
