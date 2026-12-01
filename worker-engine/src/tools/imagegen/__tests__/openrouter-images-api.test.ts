import { afterEach, expect, mock, test } from "bun:test";
import { imageToolErrorPayload } from "../../mcp-imagegen.ts";
import { resolveImageModelReference } from "../model-catalog.ts";
import { editImage, generateImage } from "../openrouter-client.ts";
import { OpenRouterResponseError } from "../openrouter-error-envelope.ts";
import { probeImageModel } from "../probe.ts";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});
const models = ["openai/gpt-image-2.5-sunburst", "openai/gpt-image-2.5-flare"] as const;
const image = "data:image/png;base64,iVBORw0KGgo=";
const response = {
  created: 1788916368,
  data: [{ b64_json: "iVBORw0KGgo=", media_type: "image/png" }],
  usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30, cost: 0.12 },
};
for (const model of models) {
  const config = { model, apiKey: "test", baseUrl: "https://openrouter.ai/api/v1", timeoutMs: 1000, initialDelayMs: 0 };
  test(`${model} generates through Images API with references and real usage`, async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    globalThis.fetch = mock(async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return Response.json(response);
    }) as unknown as typeof fetch;
    const result = await generateImage(
      { prompt: "a fox", aspect_ratio: "16:9", size: "1536x1024", reference_images: [image] },
      config,
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${config.baseUrl}/images`);
    expect(calls[0]?.body).toMatchObject({
      model,
      n: 1,
      output_format: "png",
      size: "1536x1024",
      input_references: [{ type: "image_url", image_url: { url: image } }],
    });
    // OpenRouter treats an explicit pixel size as authoritative and rejects a
    // mismatched aspect_ratio beside it with 400, so the size alone carries shape.
    expect("aspect_ratio" in (calls[0]?.body ?? {})).toBe(false);
    expect(calls[0]?.body.messages).toBeUndefined();
    expect(result).toMatchObject({
      model,
      image_data: image,
      cost_usd: 0.12,
      usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
    });
    expect(result.size_adjusted).toBeUndefined();
  });
  test(`${model} keeps the aspect ratio beside a size tier`, async () => {
    // A tier such as "2K" sets resolution only and combines with aspect_ratio;
    // only an exact pixel size carries the shape by itself.
    const bodies: Record<string, unknown>[] = [];
    globalThis.fetch = mock(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json(response);
    }) as unknown as typeof fetch;
    const result = await generateImage({ prompt: "a hero", aspect_ratio: "16:9", size: "2K" }, config);
    expect(bodies[0]).toMatchObject({ size: "2K", aspect_ratio: "16:9" });
    expect(result.size_adjusted).toBeUndefined();
  });
  // Production 14–16.10: OpenRouter 400 "Invalid size '1920x1080'. Width and
  // height must both be divisible by 16." for openai/gpt-image-2.5-sunburst.
  test(`${model} sends the nearest valid pixel size and reports the adjustment`, async () => {
    const bodies: Record<string, unknown>[] = [];
    globalThis.fetch = mock(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json(response);
    }) as unknown as typeof fetch;
    const result = await generateImage({ prompt: "a hero", aspect_ratio: "16:9", size: "1920x1080" }, config);
    expect(bodies[0]?.size).toBe("1920x1088");
    expect(String(bodies[0]?.prompt)).toContain("target resolution 1920x1088");
    expect(result.size_adjusted).toEqual({
      requested: "1920x1080",
      used: "1920x1088",
      reason: expect.stringContaining("divisible by 16"),
    });
  });
  test(`${model} keeps aspect_ratio when no pixel size is requested`, async () => {
    let body: Record<string, unknown> = {};
    globalThis.fetch = mock(async (_url, init) => {
      body = JSON.parse(String(init?.body));
      return Response.json(response);
    }) as unknown as typeof fetch;
    await generateImage({ prompt: "a hero", aspect_ratio: "16:9" }, config);
    expect(body.aspect_ratio).toBe("16:9");
    expect("size" in body).toBe(false);
  });
  test(`${model} edits without embedding reference bytes in prompt`, async () => {
    let body: Record<string, unknown> = {};
    globalThis.fetch = mock(async (url, init) => {
      expect(String(url)).toBe(`${config.baseUrl}/images`);
      body = JSON.parse(String(init?.body));
      return Response.json(response);
    }) as unknown as typeof fetch;
    expect(
      (await editImage({ image_url: image, instruction: "make the background blue", mask_url: image }, config))
        .image_data,
    ).toBe(image);
    expect(body.input_references).toEqual([
      { type: "image_url", image_url: { url: image } },
      { type: "image_url", image_url: { url: image } },
    ]);
    expect(String(body.prompt)).not.toContain("base64");
  });
  test(`${model} startup probe recognizes the Images API response`, async () => {
    const result = await probeImageModel({
      ...config,
      fetchImpl: async (url, init) => {
        expect(String(url)).toBe(`${config.baseUrl}/images`);
        expect(JSON.parse(String(init?.body)).model).toBe(model);
        return Response.json(response);
      },
    });
    expect(result.ok).toBe(true);
  });
  // Production 23.10: both failed chats asked for 2048x2048. A real 2048x2048
  // GPT Image 2.5 photo PNG measured 9.5–10.4M base64 characters, past the
  // 8,257,528 where Bun's regex engine silently failed the old base64 pattern,
  // so a generated and billed image was rejected as "malformed".
  test(`${model} returns a 2048x2048-sized image instead of calling it malformed`, async () => {
    const png = Buffer.alloc(7_500_000, 0x5a);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const b64 = png.toString("base64");
    expect(b64.length).toBeGreaterThan(8_257_528);
    globalThis.fetch = mock(async () =>
      Response.json({ ...response, data: [{ b64_json: b64, media_type: "image/png" }] }),
    ) as unknown as typeof fetch;
    const result = await generateImage({ prompt: "remaster", aspect_ratio: "1:1", size: "2048x2048" }, config);
    expect(result.image_data).toBe(`data:image/png;base64,${b64}`);
    expect(result.cost_usd).toBe(0.12);
  });
  test(`${model} keeps a valid image whatever optional fields the provider leaves null or wraps`, async () => {
    // Documented: media_type "may be omitted"; usage.cost is number|null.
    for (const variant of [
      { data: [{ b64_json: "iVBORw0KGgo=", media_type: null }], usage: { ...response.usage, cost: null } },
      { data: [{ b64_json: "iVBORw0KGgo=" }], usage: null },
      { data: [{ b64_json: "iVBORw0KGgo=" }], usage: { prompt_tokens: null, is_byok: null } },
      { data: [{ b64_json: "iVBORw0KGgo=" }], usage: "not an object" },
    ]) {
      globalThis.fetch = mock(async () => Response.json({ created: 1, ...variant })) as unknown as typeof fetch;
      const result = await generateImage({ prompt: "fox", aspect_ratio: "1:1" }, config);
      expect(result.image_data).toBe(image);
    }
  });
  test(`${model} keeps the reported cost when another usage field is broken`, async () => {
    globalThis.fetch = mock(async () =>
      Response.json({
        ...response,
        usage: { prompt_tokens: "ten", completion_tokens: 5, total_tokens: null, cost: 0.07 },
      }),
    ) as unknown as typeof fetch;
    const result = await generateImage({ prompt: "fox", aspect_ratio: "1:1" }, config);
    expect(result.cost_usd).toBe(0.07);
    expect(result.usage).toEqual({ prompt_tokens: 0, completion_tokens: 5, total_tokens: 0 });
  });
  test(`${model} keeps the declared JPEG or WebP media type`, async () => {
    globalThis.fetch = mock(async () =>
      Response.json({ ...response, data: [{ b64_json: "/9j/4AAQ", media_type: "image/jpeg" }] }),
    ) as unknown as typeof fetch;
    expect((await generateImage({ prompt: "fox", aspect_ratio: "1:1" }, config)).image_data).toBe(
      "data:image/jpeg;base64,/9j/4AAQ",
    );
  });
  // Production 23.10: two 2048x2048 remaster calls failed with "missing or
  // malformed image/usage data" and no reason. OpenRouter sends 200 before the
  // model runs and reports a later failure as a 200 holding only `error`.
  test(`${model} reports the provider's reason from an error sent with HTTP 200`, async () => {
    const calls: number[] = [];
    globalThis.fetch = mock(async () => {
      calls.push(1);
      return Response.json({
        error: {
          code: 400,
          message: "Provider returned error",
          metadata: {
            provider_name: "OpenAI",
            raw: JSON.stringify({ error: { message: "Your request was rejected by the safety system." } }),
          },
        },
      });
    }) as unknown as typeof fetch;
    const failure = generateImage({ prompt: "fox", aspect_ratio: "1:1", size: "2048x2048" }, config);
    await expect(failure).rejects.toBeInstanceOf(OpenRouterResponseError);
    await expect(failure).rejects.toThrow(
      "OpenRouter API error (400): Provider returned error: Your request was rejected by the safety system.",
    );
    // A 4xx is the provider's verdict on this request; retrying earns the same.
    expect(calls).toHaveLength(1);
    // What the agent reads: the provider's verdict, mapped to plain guidance.
    const message = await failure.then(
      () => "",
      (error: Error) => error.message,
    );
    expect(imageToolErrorPayload(message, ["fox"]).error).toContain("content filter");
  });
  test(`${model} retries a 5xx sent with HTTP 200 like any other 5xx`, async () => {
    let calls = 0;
    globalThis.fetch = mock(async () => {
      calls++;
      return calls === 1
        ? Response.json({ error: { code: 502, message: "Provider returned error" } })
        : Response.json(response);
    }) as unknown as typeof fetch;
    expect((await generateImage({ prompt: "fox", aspect_ratio: "1:1" }, config)).image_data).toBe(image);
    expect(calls).toBe(2);
  });
  test(`${model} retries a 200-status provider error whose reason says it timed out, as the HTTP path does`, async () => {
    let calls = 0;
    globalThis.fetch = mock(async () => {
      calls++;
      return Response.json({ error: { code: 408, message: "Upstream request timed out" } });
    }) as unknown as typeof fetch;
    await expect(generateImage({ prompt: "fox", aspect_ratio: "1:1" }, config)).rejects.toThrow(
      "OpenRouter API error (408): Upstream request timed out",
    );
    expect(calls).toBe(2);
  });
  test(`${model} edit reports the provider's reason from an error sent with HTTP 200`, async () => {
    globalThis.fetch = mock(async () =>
      Response.json({ error: { code: 403, message: "Input flagged", metadata: { reasons: ["violence"] } } }),
    ) as unknown as typeof fetch;
    await expect(editImage({ image_url: image, instruction: "make it red" }, config)).rejects.toThrow(
      "OpenRouter API error (403): Input flagged: violence",
    );
  });
  test(`${model} names an image-less answer and an image Studio cannot read`, async () => {
    for (const [body, message] of [
      [{ created: 1, data: [] }, "OpenRouter Images API did not return an image and gave no reason"],
      [{ created: 1 }, "OpenRouter Images API did not return an image and gave no reason"],
      [{ ...response, data: [{ b64_json: "" }] }, "data[0].b64_json is empty"],
      [{ ...response, data: [{ b64_json: 42 }] }, "data[0].b64_json is not a string"],
      [{ ...response, data: [{ b64_json: "not base64!" }] }, "data[0].b64_json is not base64"],
      [
        { ...response, data: [{ b64_json: "iVBORw0KGgo=", media_type: "text/html" }] },
        'data[0].media_type "text/html" is not PNG, JPEG or WebP',
      ],
      [
        { ...response, data: [{ b64_json: "PHN2Zz4=", media_type: "image/svg+xml" }] },
        'data[0].media_type "image/svg+xml" is not PNG, JPEG or WebP',
      ],
    ] as const) {
      globalThis.fetch = mock(async () => Response.json(body)) as unknown as typeof fetch;
      const failure = generateImage({ prompt: "fox", aspect_ratio: "1:1" }, config);
      await expect(failure).rejects.toBeInstanceOf(OpenRouterResponseError);
      await expect(failure).rejects.toThrow(message);
    }
  });
  test(`${model} logs the response shape of a failure, never its bytes or the prompt`, async () => {
    const lines: string[] = [];
    const originalConsoleError = console.error;
    console.error = (line: unknown) => lines.push(String(line));
    try {
      globalThis.fetch = mock(async () =>
        Response.json({ created: 1, data: [{ b64_json: "iVBORw0KGgo=", media_type: "image/avif" }] }),
      ) as unknown as typeof fetch;
      await generateImage({ prompt: "a secret remaster prompt", aspect_ratio: "1:1" }, config).catch(() => {});
    } finally {
      console.error = originalConsoleError;
    }
    const logged = lines.map((line) => JSON.parse(line)).find((line) => line.msg === "imagegen error");
    expect(logged).toMatchObject({
      model,
      http_status: 200,
      error_kind: "unreadable_image",
      response_shape: { created: "number", data: { "array(1)": { b64_json: "string(12)", media_type: "string(10)" } } },
    });
    expect(lines.join("\n")).not.toContain("iVBORw0KGgo=");
    expect(lines.join("\n")).not.toContain("secret remaster");
  });
}

test("GPT Image 2.5 prose preserves the requested variant", () => {
  expect(resolveImageModelReference("use GPT img 2.5 Sunburst")).toBe(models[0]);
  expect(resolveImageModelReference("use GPT Image 2.5 Flare")).toBe(models[1]);
  expect(resolveImageModelReference("GPT Image 2.5")).toBeNull();
});

// OpenRouter answers FLUX 3 on /chat/completions with 404 "use the /api/v1/images
// endpoint", and on /images with 400 "FLUX 3 Image does not support: output_format"
// or "takes a resolution tier ... not pixel dimensions" for a pixel `size`.
test("FLUX 3 Image generates through Images API without output_format or pixel size", async () => {
  const config = {
    model: "black-forest-labs/flux-3-image",
    apiKey: "test",
    baseUrl: "https://openrouter.ai/api/v1",
    timeoutMs: 1000,
    initialDelayMs: 0,
  };
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  globalThis.fetch = mock(async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return Response.json(response);
  }) as unknown as typeof fetch;

  await generateImage({ prompt: "a fox", aspect_ratio: "16:9", size: "1920x1080" }, config);

  expect(calls).toHaveLength(1);
  expect(calls[0]?.url).toBe(`${config.baseUrl}/images`);
  expect(calls[0]?.body.model).toBe("black-forest-labs/flux-3-image");
  expect(calls[0]?.body.aspect_ratio).toBe("16:9");
  expect("output_format" in (calls[0]?.body ?? {})).toBe(false);
  expect("size" in (calls[0]?.body ?? {})).toBe(false);
  expect(calls[0]?.body.messages).toBeUndefined();
});

test("FLUX 3 Image refuses edits before any request; they outlast the product timeout", async () => {
  const fetchSpy = mock(async () => Response.json(response));
  globalThis.fetch = fetchSpy as unknown as typeof fetch;
  await expect(
    editImage(
      { image_url: image, instruction: "make the fox blue" },
      {
        model: "black-forest-labs/flux-3-image",
        apiKey: "test",
        baseUrl: "https://openrouter.ai/api/v1",
        timeoutMs: 1000,
        initialDelayMs: 0,
      },
    ),
  ).rejects.toThrow("Image editing is not supported by black-forest-labs/flux-3-image");
  expect(fetchSpy).toHaveBeenCalledTimes(0);
});

// The chat-completions image route shares OpenRouter's 200-error contract.
test("a chat-completions image model reports an error sent with HTTP 200 instead of crashing on missing choices", async () => {
  globalThis.fetch = mock(async () =>
    Response.json({ error: { code: 429, message: "Rate limit exceeded: upstream" } }),
  ) as unknown as typeof fetch;
  const config = {
    model: "google/gemini-3-pro-image",
    apiKey: "test",
    baseUrl: "https://openrouter.ai/api/v1",
    timeoutMs: 1000,
    initialDelayMs: 0,
  };
  await expect(generateImage({ prompt: "a fox", aspect_ratio: "1:1" }, config)).rejects.toThrow(
    "OpenRouter API error (429): Rate limit exceeded: upstream",
  );
  globalThis.fetch = mock(async () => Response.json({ id: "gen" })) as unknown as typeof fetch;
  const failure = generateImage({ prompt: "a fox", aspect_ratio: "1:1" }, config);
  await expect(failure).rejects.toBeInstanceOf(OpenRouterResponseError);
  await expect(failure).rejects.toThrow("No choices in OpenRouter response");
});
