import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { VIDEO_SIZE_BY_ASPECT } from "../../../queue/video-generation-worker.ts";
import { BROKER_UPSTREAM_RESPONSE_HEADER } from "../../../sandbox/proxy/upstream-transport-contract.ts";
import {
  generateVideo,
  getVideoGenerationFailureMetadata,
  type OpenRouterVideoConfig,
} from "../openrouter-video-client.ts";
import { saveVideoData } from "../video-storage.ts";

const TEST_CONFIG: OpenRouterVideoConfig = {
  apiKey: "test-key-123",
  model: "google/veo-3.1-fast",
  timeoutMs: 5_000,
  baseUrl: "https://openrouter.ai/api/v1",
  pollIntervalMs: 10,
  retryInitialDelayMs: 10,
};

const BROKER_TEST_CONFIG: OpenRouterVideoConfig = {
  ...TEST_CONFIG,
  baseUrl: "https://studio.example.test/proxy/openrouter/api/v1",
};

const SUBMIT_RESPONSE = {
  id: "job-abc123",
  polling_url: "/api/v1/videos/job-abc123",
  status: "pending",
  generation_id: "gen-xyz789",
};

const COMPLETED_RESPONSE = {
  id: "job-abc123",
  polling_url: "/api/v1/videos/job-abc123",
  status: "completed",
  generation_id: "gen-xyz789",
  unsigned_urls: ["https://openrouter.ai/api/v1/videos/job-abc123/content?index=0"],
  usage: { cost: 0.85, is_byok: false },
};

const VALID_MP4_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x10, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x00, 0x00,
]);

let originalFetch: typeof globalThis.fetch;

beforeEach(() => {
  originalFetch = globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function videoResponse(bytes: Uint8Array = VALID_MP4_BYTES): Response {
  return new Response(bytes.buffer as ArrayBuffer, {
    status: 200,
    headers: { "Content-Type": "video/mp4" },
  });
}

test("generateVideo submits, polls, and downloads from OpenRouter", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];

  globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
    const urlString = typeof url === "string" ? url : url.toString();
    calls.push({ url: urlString, init });

    if (urlString === "https://openrouter.ai/api/v1/videos") {
      return jsonResponse(SUBMIT_RESPONSE, 202);
    }
    if (urlString === "https://openrouter.ai/api/v1/videos/job-abc123") {
      return jsonResponse(COMPLETED_RESPONSE);
    }
    if (urlString === "https://openrouter.ai/api/v1/videos/job-abc123/content?index=0") {
      return videoResponse();
    }

    return new Response("unexpected url", { status: 500 });
  }) as unknown as typeof globalThis.fetch;

  const result = await generateVideo({ prompt: "A sunset over the ocean", seconds: 8, size: "1920x1080" }, TEST_CONFIG);

  expect(calls[0]?.url).toBe("https://openrouter.ai/api/v1/videos");
  expect(calls[0]?.init?.method).toBe("POST");

  const submitHeaders = calls[0]?.init?.headers as Record<string, string>;
  expect(submitHeaders.Authorization).toBe("Bearer test-key-123");
  expect(submitHeaders["Content-Type"]).toBe("application/json");

  const body = JSON.parse(calls[0]?.init?.body as string);
  expect(body).toEqual({
    model: "google/veo-3.1-fast",
    prompt: "A sunset over the ocean",
    aspect_ratio: "16:9",
    resolution: "1080p",
    duration: 8,
  });

  expect(calls[1]?.url).toBe("https://openrouter.ai/api/v1/videos/job-abc123");
  expect(calls[2]?.url).toBe("https://openrouter.ai/api/v1/videos/job-abc123/content?index=0");

  const downloadHeaders = calls[2]?.init?.headers as Record<string, string>;
  expect(downloadHeaders.Authorization).toBe("Bearer test-key-123");

  expect(Array.from(new Uint8Array(result.video_data))).toEqual(Array.from(VALID_MP4_BYTES));
  expect(result.source_url).toBe("https://openrouter.ai/api/v1/videos/job-abc123/content?index=0");
  expect(result.job_id).toBe("job-abc123");
  expect(result.generation_id).toBe("gen-xyz789");
  expect(result.model).toBe("google/veo-3.1-fast");
  expect(result.cost_usd).toBe(0.85);
  expect(result.duration_seconds).toBe(8);
  expect(result.submit_count).toBe(1);
  expect(result.poll_count).toBe(1);
});

function captureSubmitBody(): () => Record<string, unknown> {
  let captured: Record<string, unknown> = {};

  globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
    const urlString = typeof url === "string" ? url : url.toString();
    if (urlString === "https://openrouter.ai/api/v1/videos") {
      captured = JSON.parse(init?.body as string);
      return jsonResponse(SUBMIT_RESPONSE, 202);
    }
    if (urlString === "https://openrouter.ai/api/v1/videos/job-abc123") return jsonResponse(COMPLETED_RESPONSE);
    return videoResponse();
  }) as unknown as typeof globalThis.fetch;

  return () => captured;
}

test("generateVideo maps vertical size to OpenRouter aspect ratio", async () => {
  const submitBody = captureSubmitBody();

  await generateVideo({ prompt: "A vertical product reveal", size: "1080x1920" }, TEST_CONFIG);

  expect(submitBody().aspect_ratio).toBe("9:16");
  expect(submitBody().resolution).toBe("1080p");
  expect(submitBody().duration).toBeUndefined();
});

test("generateVideo keeps a square size square on a model with a square provider size", async () => {
  const submitBody = captureSubmitBody();

  await generateVideo(
    { prompt: "A square feed post", size: "1080x1080" },
    { ...TEST_CONFIG, model: "alibaba/wan-2.7" },
  );

  expect(submitBody().aspect_ratio).toBe("1:1");
});

test("generateVideo falls back to the canonical aspect for a square size Veo cannot render", async () => {
  const submitBody = captureSubmitBody();

  await generateVideo({ prompt: "A square feed post", size: "1080x1080" }, TEST_CONFIG);

  expect(submitBody().aspect_ratio).toBe("16:9");
  expect(submitBody().aspect_ratio).not.toBe("9:16");
});

test("generateVideo keeps the 4:5 size vertical", async () => {
  const submitBody = captureSubmitBody();

  await generateVideo({ prompt: "A 4:5 feed post", size: "864x1080" }, TEST_CONFIG);

  expect(submitBody().aspect_ratio).toBe("9:16");
});

test("every size the video worker emits survives the aspect decode", async () => {
  // The worker holds the project aspect and encodes it as a pixel size that this
  // client decodes back. An unrecognised size silently drops the aspect from the
  // request body and the provider picks its own — so the two halves are pinned
  // together here, not just each against itself.
  const portrait = new Set(["9:16", "4:5"]);

  for (const [projectAspect, size] of Object.entries(VIDEO_SIZE_BY_ASPECT)) {
    const submitBody = captureSubmitBody();
    // wan-2.7 declares every aspect the worker can ask for, so the clamp is a
    // no-op and the decode is what is under test.
    await generateVideo({ prompt: "seam", size }, { ...TEST_CONFIG, model: "alibaba/wan-2.7" });

    expect({ projectAspect, aspect: submitBody().aspect_ratio }).toEqual({
      projectAspect,
      aspect: portrait.has(projectAspect) ? "9:16" : projectAspect,
    });
  }
});

test("generateVideo clamps a 1080p size down for a 720p-only model", async () => {
  const submitBody = captureSubmitBody();

  await generateVideo(
    { prompt: "A cinematic pan", size: "1920x1080", seconds: 20 },
    { ...TEST_CONFIG, model: "bytedance/seedance-2.0-fast" },
  );

  expect(submitBody().resolution).toBe("720p");
  expect(submitBody().duration).toBe(15);
});

test("generateVideo throws on failed OpenRouter job", async () => {
  globalThis.fetch = mock(async (url: string | URL | Request) => {
    const urlString = typeof url === "string" ? url : url.toString();
    if (urlString === "https://openrouter.ai/api/v1/videos") return jsonResponse(SUBMIT_RESPONSE, 202);
    return jsonResponse({
      id: "job-abc123",
      polling_url: "/api/v1/videos/job-abc123",
      status: "failed",
      error: "Content policy violation",
    });
  }) as unknown as typeof globalThis.fetch;

  await expect(generateVideo({ prompt: "test" }, TEST_CONFIG)).rejects.toThrow(
    "OpenRouter video generation failed: Content policy violation",
  );
});

test.each([
  ["cancelled", "Job was cancelled"],
  ["expired", "Job exceeded maximum time to live"],
] as const)("generateVideo throws on %s OpenRouter job", async (status, error) => {
  globalThis.fetch = mock(async (url: string | URL | Request) => {
    const urlString = typeof url === "string" ? url : url.toString();
    if (urlString === "https://openrouter.ai/api/v1/videos") return jsonResponse(SUBMIT_RESPONSE, 202);
    return jsonResponse({
      id: "job-abc123",
      polling_url: "/api/v1/videos/job-abc123",
      status,
      error,
    });
  }) as unknown as typeof globalThis.fetch;

  await expect(generateVideo({ prompt: "test" }, TEST_CONFIG)).rejects.toThrow(
    `OpenRouter video generation ${status}: ${error}`,
  );
});

test("generateVideo throws on malformed submit response", async () => {
  globalThis.fetch = mock(async () => {
    return jsonResponse({ status: "pending" }, 202);
  }) as unknown as typeof globalThis.fetch;

  await expect(generateVideo({ prompt: "test" }, TEST_CONFIG)).rejects.toThrow(
    "Malformed OpenRouter video submit response",
  );
});

// OpenRouter reports a failure after its headers went out as a 200 holding only
// `{ error }`; the submit names that reason instead of "malformed".
test("generateVideo names the provider's reason from an error sent with HTTP 200 at submit", async () => {
  globalThis.fetch = mock(async () =>
    jsonResponse({
      error: { code: 400, message: "Provider returned error", metadata: { raw: "duration not supported" } },
    }),
  ) as unknown as typeof globalThis.fetch;

  await expect(generateVideo({ prompt: "test" }, TEST_CONFIG)).rejects.toThrow(
    "OpenRouter API error (400): Provider returned error: duration not supported",
  );
});

test("generateVideo names the provider's reason from an error sent with HTTP 200 while polling", async () => {
  globalThis.fetch = mock(async (url: string | URL | Request) => {
    const urlString = typeof url === "string" ? url : url.toString();
    if (urlString === "https://openrouter.ai/api/v1/videos") return jsonResponse(SUBMIT_RESPONSE, 202);
    return jsonResponse({ error: { code: 502, message: "Provider returned error", metadata: { raw: "job lost" } } });
  }) as unknown as typeof globalThis.fetch;

  await expect(generateVideo({ prompt: "test" }, TEST_CONFIG)).rejects.toThrow(
    "OpenRouter API error (502): Provider returned error: job lost",
  );
});

test.each(["", "   ", ".", ".."])("generateVideo rejects unsafe provider job id %j before polling", async (jobId) => {
  const calls: string[] = [];
  globalThis.fetch = mock(async (url: string | URL | Request) => {
    const urlString = typeof url === "string" ? url : url.toString();
    calls.push(urlString);
    if (calls.length === 1) {
      return jsonResponse({ ...SUBMIT_RESPONSE, id: jobId }, 202);
    }
    return new Response("unexpected poll", { status: 500 });
  }) as unknown as typeof globalThis.fetch;

  await expect(generateVideo({ prompt: "test" }, BROKER_TEST_CONFIG)).rejects.toThrow(
    "Malformed OpenRouter video submit response: invalid id",
  );
  expect(calls).toEqual(["https://studio.example.test/proxy/openrouter/api/v1/videos"]);
});

test("generateVideo rejects empty downloaded content", async () => {
  globalThis.fetch = mock(async (url: string | URL | Request) => {
    const urlString = typeof url === "string" ? url : url.toString();
    if (urlString === "https://openrouter.ai/api/v1/videos") return jsonResponse(SUBMIT_RESPONSE, 202);
    if (urlString === "https://openrouter.ai/api/v1/videos/job-abc123") return jsonResponse(COMPLETED_RESPONSE);
    return videoResponse(new Uint8Array());
  }) as unknown as typeof globalThis.fetch;

  await expect(generateVideo({ prompt: "test" }, TEST_CONFIG)).rejects.toThrow("OpenRouter video content was empty");
});

test("generateVideo falls back to content endpoint when unsigned_urls is absent", async () => {
  const calls: string[] = [];
  const completedWithoutUnsignedUrl = {
    id: "job-abc123",
    polling_url: "/api/v1/videos/job-abc123",
    status: "completed",
    generation_id: "gen-xyz789",
    usage: { cost: 0.85, is_byok: false },
  };

  globalThis.fetch = mock(async (url: string | URL | Request) => {
    const urlString = typeof url === "string" ? url : url.toString();
    calls.push(urlString);
    if (urlString === "https://openrouter.ai/api/v1/videos") return jsonResponse(SUBMIT_RESPONSE, 202);
    if (urlString === "https://openrouter.ai/api/v1/videos/job-abc123")
      return jsonResponse(completedWithoutUnsignedUrl);
    if (urlString === "https://openrouter.ai/api/v1/videos/job-abc123/content?index=0") {
      return videoResponse();
    }
    return new Response("unexpected url", { status: 500 });
  }) as unknown as typeof globalThis.fetch;

  const result = await generateVideo({ prompt: "test" }, TEST_CONFIG);

  expect(calls).toContain("https://openrouter.ai/api/v1/videos/job-abc123/content?index=0");
  expect(result.source_url).toBe("https://openrouter.ai/api/v1/videos/job-abc123/content?index=0");
  expect(Array.from(new Uint8Array(result.video_data))).toEqual(Array.from(VALID_MP4_BYTES));
});

test("generateVideo keeps root-relative polling URLs under a brokered OpenRouter base URL", async () => {
  const calls: string[] = [];
  const brokerConfig = {
    ...TEST_CONFIG,
    baseUrl: "https://studio.example.test/proxy/openrouter/api/v1",
  };
  const completedWithOffOriginUnsignedUrl = {
    ...COMPLETED_RESPONSE,
    unsigned_urls: ["https://video-cdn.example.com/job-abc123.mp4"],
  };

  globalThis.fetch = mock(async (url: string | URL | Request) => {
    const urlString = typeof url === "string" ? url : url.toString();
    calls.push(urlString);
    if (urlString === "https://studio.example.test/proxy/openrouter/api/v1/videos") {
      return jsonResponse(SUBMIT_RESPONSE, 202);
    }
    if (urlString === "https://studio.example.test/proxy/openrouter/api/v1/videos/job-abc123") {
      return jsonResponse(completedWithOffOriginUnsignedUrl);
    }
    if (urlString === "https://studio.example.test/proxy/openrouter/api/v1/videos/job-abc123/content?index=0") {
      return videoResponse();
    }
    return new Response("unexpected url", { status: 500 });
  }) as unknown as typeof globalThis.fetch;

  const result = await generateVideo({ prompt: "test" }, brokerConfig);

  expect(calls).toEqual([
    "https://studio.example.test/proxy/openrouter/api/v1/videos",
    "https://studio.example.test/proxy/openrouter/api/v1/videos/job-abc123",
    "https://studio.example.test/proxy/openrouter/api/v1/videos/job-abc123/content?index=0",
  ]);
  expect(result.source_url).toBe(
    "https://studio.example.test/proxy/openrouter/api/v1/videos/job-abc123/content?index=0",
  );
  expect(Array.from(new Uint8Array(result.video_data))).toEqual(Array.from(VALID_MP4_BYTES));
});

test("generateVideo keeps absolute OpenRouter polling URLs behind the broker", async () => {
  const calls: string[] = [];
  const absoluteSubmit = {
    ...SUBMIT_RESPONSE,
    polling_url: "https://openrouter.ai/api/v1/videos/job-abc123",
  };

  globalThis.fetch = mock(async (url: string | URL | Request) => {
    const urlString = typeof url === "string" ? url : url.toString();
    calls.push(urlString);
    if (urlString === "https://studio.example.test/proxy/openrouter/api/v1/videos") {
      return jsonResponse(absoluteSubmit, 202);
    }
    if (urlString === "https://studio.example.test/proxy/openrouter/api/v1/videos/job-abc123") {
      return jsonResponse(COMPLETED_RESPONSE);
    }
    if (urlString === "https://studio.example.test/proxy/openrouter/api/v1/videos/job-abc123/content?index=0") {
      return videoResponse();
    }
    if (urlString === absoluteSubmit.polling_url) {
      throw Object.assign(new Error("direct provider egress is blocked"), { code: "ConnectionRefused" });
    }
    return new Response("unexpected url", { status: 500 });
  }) as unknown as typeof globalThis.fetch;

  const result = await generateVideo(
    { prompt: "test" },
    { ...BROKER_TEST_CONFIG, model: "bytedance/seedance-2.0-fast" },
  );

  expect(calls).toEqual([
    "https://studio.example.test/proxy/openrouter/api/v1/videos",
    "https://studio.example.test/proxy/openrouter/api/v1/videos/job-abc123",
    "https://studio.example.test/proxy/openrouter/api/v1/videos/job-abc123/content?index=0",
  ]);
  expect(result.submit_count).toBe(1);
  expect(result.poll_count).toBe(1);
});

test("generateVideo keeps an absolute polling URL unchanged in direct mode", async () => {
  const calls: string[] = [];
  const absoluteSubmit = {
    ...SUBMIT_RESPONSE,
    polling_url: "https://openrouter.ai/api/v1/videos/job-abc123?source=submit",
  };

  globalThis.fetch = mock(async (url: string | URL | Request) => {
    const urlString = typeof url === "string" ? url : url.toString();
    calls.push(urlString);
    if (urlString === "https://openrouter.ai/api/v1/videos") return jsonResponse(absoluteSubmit, 202);
    if (urlString === absoluteSubmit.polling_url) return jsonResponse(COMPLETED_RESPONSE);
    if (urlString === "https://openrouter.ai/api/v1/videos/job-abc123/content?index=0") return videoResponse();
    return new Response("unexpected url", { status: 500 });
  }) as unknown as typeof globalThis.fetch;

  await generateVideo({ prompt: "test" }, TEST_CONFIG);

  expect(calls[1]).toBe(absoluteSubmit.polling_url);
});

test("generateVideo rejects a cross-origin polling URL in direct mode without sending the API key", async () => {
  const calls: Array<{ url: string; authorization?: string }> = [];
  const absoluteSubmit = {
    ...SUBMIT_RESPONSE,
    polling_url: "https://attacker.example/videos/job-abc123",
  };

  globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
    const urlString = typeof url === "string" ? url : url.toString();
    const headers = init?.headers as Record<string, string> | undefined;
    calls.push({ url: urlString, authorization: headers?.Authorization });
    if (urlString === "https://openrouter.ai/api/v1/videos") {
      return jsonResponse(absoluteSubmit, 202);
    }
    return jsonResponse(COMPLETED_RESPONSE);
  }) as unknown as typeof globalThis.fetch;

  let caught: unknown;
  try {
    await generateVideo({ prompt: "test" }, TEST_CONFIG);
  } catch (error) {
    caught = error;
  }

  expect((caught as Error).message).toContain("polling URL origin");
  expect(getVideoGenerationFailureMetadata(caught)).toEqual({
    stage: "poll",
    category: "malformed_response",
    httpStatus: undefined,
    jobIdPresent: true,
    jobId: "job-abc123",
    submitCount: 1,
    pollCount: 0,
  });
  expect(calls).toEqual([
    {
      url: "https://openrouter.ai/api/v1/videos",
      authorization: "Bearer test-key-123",
    },
  ]);
});

test("generateVideo encodes a brokered provider job id as one path segment", async () => {
  const calls: string[] = [];
  const jobId = "job/with?reserved#characters";
  const submit = {
    ...SUBMIT_RESPONSE,
    id: jobId,
    polling_url: "https://openrouter.ai/api/v1/videos/untrusted-path",
  };
  const completed = {
    ...COMPLETED_RESPONSE,
    id: jobId,
  };
  const encodedJobId = encodeURIComponent(jobId);

  globalThis.fetch = mock(async (url: string | URL | Request) => {
    const urlString = typeof url === "string" ? url : url.toString();
    calls.push(urlString);
    if (urlString === "https://studio.example.test/proxy/openrouter/api/v1/videos") {
      return jsonResponse(submit, 202);
    }
    if (urlString === `https://studio.example.test/proxy/openrouter/api/v1/videos/${encodedJobId}`) {
      return jsonResponse(completed);
    }
    if (urlString === `https://studio.example.test/proxy/openrouter/api/v1/videos/${encodedJobId}/content?index=0`) {
      return videoResponse();
    }
    return new Response("unexpected url", { status: 500 });
  }) as unknown as typeof globalThis.fetch;

  await generateVideo({ prompt: "test" }, BROKER_TEST_CONFIG);

  expect(calls).toEqual([
    "https://studio.example.test/proxy/openrouter/api/v1/videos",
    `https://studio.example.test/proxy/openrouter/api/v1/videos/${encodedJobId}`,
    `https://studio.example.test/proxy/openrouter/api/v1/videos/${encodedJobId}/content?index=0`,
  ]);
});

test("generateVideo rejects a poll response for a different provider job", async () => {
  const calls: string[] = [];
  globalThis.fetch = mock(async (url: string | URL | Request) => {
    const urlString = typeof url === "string" ? url : url.toString();
    calls.push(urlString);
    if (urlString === "https://studio.example.test/proxy/openrouter/api/v1/videos") {
      return jsonResponse(SUBMIT_RESPONSE, 202);
    }
    if (urlString === "https://studio.example.test/proxy/openrouter/api/v1/videos/job-abc123") {
      return jsonResponse({ ...COMPLETED_RESPONSE, id: "different-job" });
    }
    return videoResponse();
  }) as unknown as typeof globalThis.fetch;

  let caught: unknown;
  try {
    await generateVideo({ prompt: "test" }, BROKER_TEST_CONFIG);
  } catch (error) {
    caught = error;
  }

  expect((caught as Error).message).toContain("different provider job");
  expect(getVideoGenerationFailureMetadata(caught)).toEqual({
    stage: "poll",
    category: "malformed_response",
    httpStatus: 200,
    jobIdPresent: true,
    jobId: "job-abc123",
    submitCount: 1,
    pollCount: 1,
  });
  expect(calls).toEqual([
    "https://studio.example.test/proxy/openrouter/api/v1/videos",
    "https://studio.example.test/proxy/openrouter/api/v1/videos/job-abc123",
  ]);
});

test("generateVideo backfills cost from /generation when the poll omits usage.cost", async () => {
  const completedWithoutCost = {
    id: "job-abc123",
    polling_url: "/api/v1/videos/job-abc123",
    status: "completed",
    generation_id: "gen-xyz789",
    unsigned_urls: ["https://openrouter.ai/api/v1/videos/job-abc123/content?index=0"],
  };

  globalThis.fetch = mock(async (url: string | URL | Request) => {
    const urlString = typeof url === "string" ? url : url.toString();
    if (urlString === "https://openrouter.ai/api/v1/videos") return jsonResponse(SUBMIT_RESPONSE, 202);
    if (urlString === "https://openrouter.ai/api/v1/videos/job-abc123") return jsonResponse(completedWithoutCost);
    if (urlString === "https://openrouter.ai/api/v1/generation?id=gen-xyz789") {
      return jsonResponse({ data: { total_cost: 0.42, is_byok: false } });
    }
    if (urlString === "https://openrouter.ai/api/v1/videos/job-abc123/content?index=0") {
      return videoResponse();
    }
    return new Response("unexpected url", { status: 500 });
  }) as unknown as typeof globalThis.fetch;

  const result = await generateVideo({ prompt: "test" }, TEST_CONFIG);

  expect(result.cost_usd).toBe(0.42);
});

test("generateVideo recomputes BYOK cost from /generation (sums upstream charge)", async () => {
  // Under BYOK the poll's usage.cost is only OpenRouter's surcharge — understated.
  const completedByok = {
    id: "job-abc123",
    polling_url: "/api/v1/videos/job-abc123",
    status: "completed",
    generation_id: "gen-xyz789",
    unsigned_urls: ["https://openrouter.ai/api/v1/videos/job-abc123/content?index=0"],
    usage: { cost: 0.05, is_byok: true },
  };

  globalThis.fetch = mock(async (url: string | URL | Request) => {
    const urlString = typeof url === "string" ? url : url.toString();
    if (urlString === "https://openrouter.ai/api/v1/videos") return jsonResponse(SUBMIT_RESPONSE, 202);
    if (urlString === "https://openrouter.ai/api/v1/videos/job-abc123") return jsonResponse(completedByok);
    if (urlString === "https://openrouter.ai/api/v1/generation?id=gen-xyz789") {
      return jsonResponse({ data: { total_cost: 0.05, upstream_inference_cost: 0.7, is_byok: true } });
    }
    if (urlString === "https://openrouter.ai/api/v1/videos/job-abc123/content?index=0") {
      return videoResponse();
    }
    return new Response("unexpected url", { status: 500 });
  }) as unknown as typeof globalThis.fetch;

  const result = await generateVideo({ prompt: "test" }, TEST_CONFIG);

  expect(result.cost_usd).toBeCloseTo(0.75, 10);
});

test("generateVideo drops BYOK cost to undefined when the /generation lookup fails", async () => {
  // Inline BYOK cost is the surcharge only; if the authoritative lookup fails
  // we must NOT record the understatement — leave it for the flagged fallback.
  const completedByok = {
    id: "job-abc123",
    polling_url: "/api/v1/videos/job-abc123",
    status: "completed",
    generation_id: "gen-xyz789",
    unsigned_urls: ["https://openrouter.ai/api/v1/videos/job-abc123/content?index=0"],
    usage: { cost: 0.05, is_byok: true },
  };

  globalThis.fetch = mock(async (url: string | URL | Request) => {
    const urlString = typeof url === "string" ? url : url.toString();
    if (urlString === "https://openrouter.ai/api/v1/videos") return jsonResponse(SUBMIT_RESPONSE, 202);
    if (urlString === "https://openrouter.ai/api/v1/videos/job-abc123") return jsonResponse(completedByok);
    if (urlString === "https://openrouter.ai/api/v1/generation?id=gen-xyz789") {
      return new Response("server error", { status: 500 });
    }
    if (urlString === "https://openrouter.ai/api/v1/videos/job-abc123/content?index=0") {
      return videoResponse();
    }
    return new Response("unexpected url", { status: 500 });
  }) as unknown as typeof globalThis.fetch;

  const result = await generateVideo({ prompt: "test" }, TEST_CONFIG);

  expect(result.cost_usd).toBeUndefined();
});

test("generateVideo never resubmits an exact broker pre-connect failure", async () => {
  let submitCount = 0;

  globalThis.fetch = mock(async (url: string | URL | Request) => {
    const urlString = typeof url === "string" ? url : url.toString();
    if (urlString === "https://studio.example.test/proxy/openrouter/api/v1/videos") {
      submitCount++;
      return jsonResponse({ error: "broker_upstream_preconnect_failed" }, 502);
    }
    return new Response("unexpected url", { status: 500 });
  }) as unknown as typeof globalThis.fetch;

  let caught: unknown;
  try {
    await generateVideo({ prompt: "test" }, BROKER_TEST_CONFIG);
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(Error);
  expect((caught as Error).message).toContain("connection failed before submission");
  expect(getVideoGenerationFailureMetadata(caught)).toEqual({
    stage: "connect",
    category: "transport",
    httpStatus: 502,
    jobIdPresent: false,
    submitCount: 1,
    pollCount: 0,
  });
  expect(submitCount).toBe(1);
});

test("generateVideo never resubmits an explicit HTTP 429 response", async () => {
  let submitCount = 0;

  globalThis.fetch = mock(async (url: string | URL | Request) => {
    const urlString = typeof url === "string" ? url : url.toString();
    if (urlString === "https://openrouter.ai/api/v1/videos") {
      submitCount++;
      return new Response("rate limit exceeded", { status: 429 });
    }
    return new Response("unexpected url", { status: 500 });
  }) as unknown as typeof globalThis.fetch;

  let caught: unknown;
  try {
    await generateVideo({ prompt: "test" }, TEST_CONFIG);
  } catch (error) {
    caught = error;
  }

  expect(getVideoGenerationFailureMetadata(caught)).toEqual({
    stage: "submit",
    category: "rate_limit",
    httpStatus: 429,
    jobIdPresent: false,
    submitCount: 1,
    pollCount: 0,
  });
  expect(submitCount).toBe(1);
});

test("generateVideo surfaces a sanitized HTTP 429 error after one submit", async () => {
  let submitCount = 0;

  globalThis.fetch = mock(async () => {
    submitCount++;
    return new Response("rate-limit-internal-detail", { status: 429 });
  }) as unknown as typeof globalThis.fetch;

  await expect(generateVideo({ prompt: "test" }, TEST_CONFIG)).rejects.toThrow(
    "Video provider rate limited the submit request. Please try again later.",
  );
  expect(submitCount).toBe(1);
});

test("generateVideo submits a Seedance first frame once when the broker outcome is unknown", async () => {
  let submitCount = 0;
  let submitBody: Record<string, unknown> | undefined;
  const firstFrameUrl = "data:image/png;base64,Zmlyc3QtZnJhbWU=";

  globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
    const urlString = typeof url === "string" ? url : url.toString();
    if (urlString === "https://studio.example.test/proxy/openrouter/api/v1/videos") {
      submitCount++;
      submitBody = JSON.parse(init?.body as string);
      return jsonResponse({ error: "broker_upstream_transport_failed" }, 502);
    }
    return new Response("unexpected url", { status: 500 });
  }) as unknown as typeof globalThis.fetch;

  await expect(
    generateVideo(
      { prompt: "Animate the source image", firstFrameUrl },
      { ...BROKER_TEST_CONFIG, model: "bytedance/seedance-2.0-fast" },
    ),
  ).rejects.toThrow("Video provider outcome is unknown, so the request was not retried to avoid duplicate charges.");
  expect(submitCount).toBe(1);
  expect(submitBody).toMatchObject({
    model: "bytedance/seedance-2.0-fast",
    frame_images: [
      {
        frame_type: "first_frame",
        type: "image_url",
        image_url: { url: firstFrameUrl },
      },
    ],
  });
});

test.each([
  ["malformed JSON", new Response("not-json", { status: 502 })],
  ["unknown discriminator", jsonResponse({ error: "unexpected_broker_error" }, 502)],
  ["extra fields", jsonResponse({ error: "broker_upstream_preconnect_failed", code: "ConnectionRefused" }, 502)],
] as const)("generateVideo never resubmits an ambiguous broker 502 with %s", async (_name, brokerResponse) => {
  let submitCount = 0;

  globalThis.fetch = mock(async (url: string | URL | Request) => {
    const urlString = typeof url === "string" ? url : url.toString();
    if (urlString === "https://studio.example.test/proxy/openrouter/api/v1/videos") {
      submitCount++;
      return brokerResponse.clone();
    }
    return new Response("unexpected url", { status: 500 });
  }) as unknown as typeof globalThis.fetch;

  await expect(generateVideo({ prompt: "test" }, BROKER_TEST_CONFIG)).rejects.toThrow(
    "Video provider outcome is unknown, so the request was not retried to avoid duplicate charges.",
  );
  expect(submitCount).toBe(1);
});

test.each([
  ["generic 500", new Response("provider-internal-secret", { status: 500 })],
  ["broker-looking 502 from a direct provider URL", jsonResponse({ error: "broker_upstream_preconnect_failed" }, 502)],
] as const)("generateVideo never resubmits a %s submit response", async (_name, providerResponse) => {
  let submitCount = 0;

  globalThis.fetch = mock(async (url: string | URL | Request) => {
    const urlString = typeof url === "string" ? url : url.toString();
    if (urlString === "https://openrouter.ai/api/v1/videos") {
      submitCount++;
      return providerResponse.clone();
    }
    return new Response("unexpected url", { status: 500 });
  }) as unknown as typeof globalThis.fetch;

  await expect(generateVideo({ prompt: "test" }, TEST_CONFIG)).rejects.toThrow(
    "Video provider outcome is unknown, so the request was not retried to avoid duplicate charges.",
  );
  expect(submitCount).toBe(1);
});

test("generateVideo never resubmits a submit timeout", async () => {
  let submitCount = 0;

  globalThis.fetch = mock(async () => {
    submitCount++;
    throw new DOMException("The operation was aborted", "AbortError");
  }) as unknown as typeof globalThis.fetch;

  await expect(generateVideo({ prompt: "test" }, TEST_CONFIG)).rejects.toThrow(
    "Video provider outcome is unknown, so the request was not retried to avoid duplicate charges.",
  );
  expect(submitCount).toBe(1);
});

test.each([
  ["ConnectionRefused", "Unable to connect. Is the computer able to access the url?"],
  ["FailedToOpenSocket", "Was there a typo in the url or port?"],
] as const)("generateVideo never message-matches an unclassified raw Bun %s submit failure", async (code, message) => {
  let submitCount = 0;

  globalThis.fetch = mock(async () => {
    submitCount++;
    throw Object.assign(new Error(message), { code });
  }) as unknown as typeof globalThis.fetch;

  await expect(generateVideo({ prompt: "test" }, TEST_CONFIG)).rejects.toThrow(
    "Video provider outcome is unknown, so the request was not retried to avoid duplicate charges.",
  );
  expect(submitCount).toBe(1);
});

test("generateVideo never returns to submit after a job id when polling fails", async () => {
  let submitCount = 0;
  let pollCount = 0;

  globalThis.fetch = mock(async (url: string | URL | Request) => {
    const urlString = typeof url === "string" ? url : url.toString();
    if (urlString === "https://openrouter.ai/api/v1/videos") {
      submitCount++;
      return jsonResponse(SUBMIT_RESPONSE, 202);
    }
    if (urlString === "https://openrouter.ai/api/v1/videos/job-abc123") {
      pollCount++;
      return new Response("poll unavailable", { status: 500 });
    }
    return new Response("unexpected url", { status: 500 });
  }) as unknown as typeof globalThis.fetch;

  let caught: unknown;
  try {
    await generateVideo({ prompt: "test" }, TEST_CONFIG);
  } catch (error) {
    caught = error;
  }

  expect((caught as Error).message).toContain("OpenRouter video API error (500)");
  expect(getVideoGenerationFailureMetadata(caught)).toEqual({
    stage: "poll",
    category: "server_error",
    httpStatus: 500,
    jobIdPresent: true,
    jobId: "job-abc123",
    submitCount: 1,
    pollCount: 3,
  });
  expect(submitCount).toBe(1);
  expect(pollCount).toBe(3);
});

test("generateVideo preserves poll failure metadata after broker URL resolution", async () => {
  const pollUrls: string[] = [];
  const absoluteSubmit = {
    ...SUBMIT_RESPONSE,
    polling_url: "https://openrouter.ai/api/v1/videos/job-abc123",
  };

  globalThis.fetch = mock(async (url: string | URL | Request) => {
    const urlString = typeof url === "string" ? url : url.toString();
    if (urlString === "https://studio.example.test/proxy/openrouter/api/v1/videos") {
      return jsonResponse(absoluteSubmit, 202);
    }
    pollUrls.push(urlString);
    throw Object.assign(new Error("broker poll transport unavailable"), { code: "ConnectionReset" });
  }) as unknown as typeof globalThis.fetch;

  let caught: unknown;
  try {
    await generateVideo({ prompt: "test" }, BROKER_TEST_CONFIG);
  } catch (error) {
    caught = error;
  }

  expect(getVideoGenerationFailureMetadata(caught)).toEqual({
    stage: "poll",
    category: "transport",
    httpStatus: undefined,
    jobIdPresent: true,
    jobId: "job-abc123",
    submitCount: 1,
    pollCount: 3,
  });
  expect(pollUrls).toEqual([
    "https://studio.example.test/proxy/openrouter/api/v1/videos/job-abc123",
    "https://studio.example.test/proxy/openrouter/api/v1/videos/job-abc123",
    "https://studio.example.test/proxy/openrouter/api/v1/videos/job-abc123",
  ]);
});

test("generateVideo never returns to submit after a job id when content download fails", async () => {
  let submitCount = 0;

  globalThis.fetch = mock(async (url: string | URL | Request) => {
    const urlString = typeof url === "string" ? url : url.toString();
    if (urlString === "https://openrouter.ai/api/v1/videos") {
      submitCount++;
      return jsonResponse(SUBMIT_RESPONSE, 202);
    }
    if (urlString === "https://openrouter.ai/api/v1/videos/job-abc123") return jsonResponse(COMPLETED_RESPONSE);
    return new Response("download unavailable", { status: 500 });
  }) as unknown as typeof globalThis.fetch;

  await expect(generateVideo({ prompt: "test" }, TEST_CONFIG)).rejects.toThrow(
    "Failed to download OpenRouter video (500): download unavailable",
  );
  expect(submitCount).toBe(1);
});

test("generateVideo reports a connection-close submit as unknown after exactly one attempt", async () => {
  let submitCount = 0;

  globalThis.fetch = mock(async () => {
    submitCount++;
    throw Object.assign(new Error("socket closed after request body"), { code: "ConnectionReset" });
  }) as unknown as typeof globalThis.fetch;

  let caught: unknown;
  try {
    await generateVideo({ prompt: "test" }, TEST_CONFIG);
  } catch (error) {
    caught = error;
  }

  expect(getVideoGenerationFailureMetadata(caught)).toEqual({
    stage: "connect",
    category: "unknown_outcome",
    httpStatus: undefined,
    jobIdPresent: false,
    submitCount: 1,
    pollCount: 0,
  });
  expect(submitCount).toBe(1);
});

test.each([400, 401, 403] as const)("generateVideo does not retry submit HTTP %d", async (status) => {
  let submitCount = 0;
  globalThis.fetch = mock(async () => {
    submitCount++;
    return new Response("provider detail", { status });
  }) as unknown as typeof globalThis.fetch;

  let caught: unknown;
  try {
    await generateVideo({ prompt: "test" }, TEST_CONFIG);
  } catch (error) {
    caught = error;
  }

  expect(getVideoGenerationFailureMetadata(caught)).toEqual({
    stage: "submit",
    category: "client_error",
    httpStatus: status,
    jobIdPresent: false,
    submitCount: 1,
    pollCount: 0,
    rejectedBy: "provider",
    reason: "provider detail",
  });
  expect(submitCount).toBe(1);
  // queue/video-generation-worker.ts classifies non-retryable jobs by this text.
  expect((caught as Error).message).toMatch(/OpenRouter video API error \(4\d\d\)/);
});

// Recorded 2026-10-16 from a direct Seedance 2.5 submit with a face first frame.
const SEEDANCE_REAL_PERSON_400 = {
  error: {
    message:
      'HTTP 400: {"error":{"code":"InputImageSensitiveContentDetected.PrivacyInformation","message":"The request failed because the input image \'content[1]\' may contain real person. Request id: 0217921530891650eb","param":"content[1]","type":"BadRequest"}}',
    code: 400,
  },
};

test("a provider submit 400 carries the provider's sanitized reason", async () => {
  globalThis.fetch = mock(async () =>
    jsonResponse(SEEDANCE_REAL_PERSON_400, 400),
  ) as unknown as typeof globalThis.fetch;

  let caught: unknown;
  try {
    await generateVideo({ prompt: "test" }, { ...TEST_CONFIG, model: "bytedance/seedance-2.5" });
  } catch (error) {
    caught = error;
  }

  const metadata = getVideoGenerationFailureMetadata(caught);
  expect(metadata?.rejectedBy).toBe("provider");
  expect(metadata?.reason).toContain("InputImageSensitiveContentDetected.PrivacyInformation");
  expect(metadata?.reason).toContain("may contain real person");
});

test("a submit reason never carries echoed data URIs, tokens, or more than 300 chars", async () => {
  const echoed = `rejected data:image/png;base64,${"A".repeat(4_000)} Bearer sk-or-v1-secretsecretsecret ${"z".repeat(600)}`;
  globalThis.fetch = mock(async () =>
    jsonResponse({ error: { message: echoed, code: 400 } }, 400),
  ) as unknown as typeof globalThis.fetch;

  let caught: unknown;
  try {
    await generateVideo({ prompt: "test" }, TEST_CONFIG);
  } catch (error) {
    caught = error;
  }

  const reason = getVideoGenerationFailureMetadata(caught)?.reason ?? "";
  expect(reason.length).toBeGreaterThan(0);
  expect(reason.length).toBeLessThanOrEqual(300);
  expect(reason).not.toContain("data:image");
  expect(reason).not.toContain("AAAA");
  expect(reason).not.toContain("sk-or-v1");
});

test("a submit reason never echoes the request's prompt or signed first frame", async () => {
  const prompt = "a secret product launch teaser for ACME";
  const firstFrameUrl = "https://bucket.s3.amazonaws.com/frames/face.png?X-Amz-Signature=abc123";
  const echoed = JSON.stringify({
    detail: [{ loc: ["body", "prompt"], msg: "too long", input: prompt }],
    firstFrameUrl,
  });
  globalThis.fetch = mock(
    async () => new Response(`HTTP 422: ${echoed}`, { status: 422 }),
  ) as unknown as typeof globalThis.fetch;

  let caught: unknown;
  try {
    await generateVideo({ prompt, firstFrameUrl }, { ...TEST_CONFIG, model: "bytedance/seedance-2.0-fast" });
  } catch (error) {
    caught = error;
  }

  const reason = getVideoGenerationFailureMetadata(caught)?.reason ?? "";
  expect(reason).toContain("too long");
  expect(reason).not.toContain("ACME");
  expect(reason).not.toContain("X-Amz-Signature");
});

test("a final 4xx keeps its own words even when they mention a rate limit", async () => {
  globalThis.fetch = mock(async () =>
    jsonResponse({ error: { message: "per-key rate limit policy forbids this model", code: 403 } }, 403),
  ) as unknown as typeof globalThis.fetch;

  let caught: unknown;
  try {
    await generateVideo({ prompt: "test" }, TEST_CONFIG);
  } catch (error) {
    caught = error;
  }

  expect(getVideoGenerationFailureMetadata(caught)?.reason).toBe("per-key rate limit policy forbids this model");
});

test("an unreadable rejection body gives no reason rather than an invented one", async () => {
  const unreadable = new Response("x", { status: 400 });
  Object.defineProperty(unreadable, "text", { value: () => Promise.reject(new Error("stream broke")) });
  globalThis.fetch = mock(async () => unreadable) as unknown as typeof globalThis.fetch;

  let caught: unknown;
  try {
    await generateVideo({ prompt: "test" }, TEST_CONFIG);
  } catch (error) {
    caught = error;
  }

  const metadata = getVideoGenerationFailureMetadata(caught);
  expect(metadata?.rejectedBy).toBe("provider");
  expect(metadata).not.toHaveProperty("reason");
  expect((caught as Error).message).toMatch(/OpenRouter video API error \(400\): Unknown error/);
});

test("an HTML page rejecting a submit is named as the reason, not pasted", async () => {
  globalThis.fetch = mock(
    async () =>
      new Response("<html><head><title>403 Forbidden</title></head><body>Forbidden</body></html>", {
        status: 403,
        headers: { "Content-Type": "text/html" },
      }),
  ) as unknown as typeof globalThis.fetch;

  let caught: unknown;
  try {
    await generateVideo({ prompt: "test" }, TEST_CONFIG);
  } catch (error) {
    caught = error;
  }

  const named = "The service answered HTTP 403 with an HTML page (text/html) instead of JSON.";
  expect(getVideoGenerationFailureMetadata(caught)).toMatchObject({ rejectedBy: "provider", reason: named });
  expect((caught as Error).message).toBe(`OpenRouter video API error (403): ${named}`);
});

test("a brokered 400 the broker wrote itself is attributed to Studio's broker", async () => {
  globalThis.fetch = mock(
    async () => new Response("invalid media request", { status: 400 }),
  ) as unknown as typeof globalThis.fetch;

  let caught: unknown;
  try {
    await generateVideo({ prompt: "test" }, BROKER_TEST_CONFIG);
  } catch (error) {
    caught = error;
  }

  expect(getVideoGenerationFailureMetadata(caught)).toMatchObject({
    stage: "submit",
    category: "client_error",
    httpStatus: 400,
    rejectedBy: "studio_broker",
    reason: "invalid media request",
  });
});

test("a brokered 400 relayed from the provider is attributed to the provider", async () => {
  globalThis.fetch = mock(
    async () =>
      new Response(JSON.stringify(SEEDANCE_REAL_PERSON_400), {
        status: 400,
        headers: { "Content-Type": "application/json", [BROKER_UPSTREAM_RESPONSE_HEADER]: "1" },
      }),
  ) as unknown as typeof globalThis.fetch;

  let caught: unknown;
  try {
    await generateVideo({ prompt: "test" }, { ...BROKER_TEST_CONFIG, model: "bytedance/seedance-2.5" });
  } catch (error) {
    caught = error;
  }

  const metadata = getVideoGenerationFailureMetadata(caught);
  expect(metadata?.rejectedBy).toBe("provider");
  expect(metadata?.reason).toContain("may contain real person");
});

test("an empty submit 4xx body is attributed but carries no invented reason", async () => {
  globalThis.fetch = mock(async () => new Response("", { status: 403 })) as unknown as typeof globalThis.fetch;

  let caught: unknown;
  try {
    await generateVideo({ prompt: "test" }, BROKER_TEST_CONFIG);
  } catch (error) {
    caught = error;
  }

  const metadata = getVideoGenerationFailureMetadata(caught);
  expect(metadata?.rejectedBy).toBe("studio_broker");
  expect(metadata && "reason" in metadata).toBe(false);
});

test.each([500, 502, 503] as const)("generateVideo does not retry ambiguous submit HTTP %d", async (status) => {
  let submitCount = 0;
  globalThis.fetch = mock(async () => {
    submitCount++;
    return new Response("provider detail", { status });
  }) as unknown as typeof globalThis.fetch;

  let caught: unknown;
  try {
    await generateVideo({ prompt: "test" }, TEST_CONFIG);
  } catch (error) {
    caught = error;
  }

  expect(getVideoGenerationFailureMetadata(caught)).toEqual({
    stage: "submit",
    category: "unknown_outcome",
    httpStatus: status,
    jobIdPresent: false,
    submitCount: 1,
    pollCount: 0,
  });
  expect(submitCount).toBe(1);
});

test.each([
  ["connection", undefined],
  ["rate limit", 429],
  ["server error", 503],
] as const)("generateVideo retries a transient poll %s against the same job only", async (_name, status) => {
  let submitCount = 0;
  let pollCount = 0;

  globalThis.fetch = mock(async (url: string | URL | Request) => {
    const urlString = typeof url === "string" ? url : url.toString();
    if (urlString === "https://openrouter.ai/api/v1/videos") {
      submitCount++;
      return jsonResponse(SUBMIT_RESPONSE, 202);
    }
    if (urlString === "https://openrouter.ai/api/v1/videos/job-abc123") {
      pollCount++;
      if (pollCount === 1) {
        if (status === undefined) throw Object.assign(new Error("connection reset"), { code: "ConnectionReset" });
        return new Response("temporary poll failure", { status });
      }
      return jsonResponse(COMPLETED_RESPONSE);
    }
    return videoResponse();
  }) as unknown as typeof globalThis.fetch;

  const result = await generateVideo({ prompt: "test" }, TEST_CONFIG);

  expect(result.job_id).toBe("job-abc123");
  expect(result.submit_count).toBe(1);
  expect(result.poll_count).toBe(2);
  expect(submitCount).toBe(1);
  expect(pollCount).toBe(2);
});

test.each([
  ["failed", "Content policy violation"],
  ["cancelled", "Job was cancelled"],
  ["expired", "Job exceeded maximum time to live"],
] as const)("generateVideo marks terminal %s without polling again", async (status, detail) => {
  let pollCount = 0;
  globalThis.fetch = mock(async (url: string | URL | Request) => {
    const urlString = typeof url === "string" ? url : url.toString();
    if (urlString === "https://openrouter.ai/api/v1/videos") return jsonResponse(SUBMIT_RESPONSE, 202);
    pollCount++;
    return jsonResponse({
      ...SUBMIT_RESPONSE,
      status,
      error: detail,
    });
  }) as unknown as typeof globalThis.fetch;

  let caught: unknown;
  try {
    await generateVideo({ prompt: "test" }, TEST_CONFIG);
  } catch (error) {
    caught = error;
  }

  expect(getVideoGenerationFailureMetadata(caught)).toEqual({
    stage: "poll",
    category: "terminal_status",
    httpStatus: undefined,
    jobIdPresent: true,
    jobId: "job-abc123",
    submitCount: 1,
    pollCount: 1,
    rejectedBy: "provider",
    reason: detail,
  });
  expect(pollCount).toBe(1);
});

// The job's own `error` is the only place OpenRouter says why an accepted job
// failed; it can quote the request, so it is redacted like a submit rejection.
test("generateVideo redacts the request from a failed job's reason", async () => {
  const prompt = "A neon skyline at dusk over the harbour";
  const firstFrameUrl = "https://cdn.example.com/frame.png?sig=secret-signature";
  globalThis.fetch = mock(async (url: string | URL | Request) => {
    const urlString = typeof url === "string" ? url : url.toString();
    if (urlString === "https://openrouter.ai/api/v1/videos") return jsonResponse(SUBMIT_RESPONSE, 202);
    return jsonResponse({
      ...SUBMIT_RESPONSE,
      status: "failed",
      error: `Content policy violation for prompt "${prompt}" with frame ${firstFrameUrl}`,
    });
  }) as unknown as typeof globalThis.fetch;

  let caught: unknown;
  try {
    await generateVideo({ prompt, firstFrameUrl }, { ...TEST_CONFIG, model: "bytedance/seedance-2.0-fast" });
  } catch (error) {
    caught = error;
  }

  const metadata = getVideoGenerationFailureMetadata(caught);
  expect(metadata).toMatchObject({ stage: "poll", category: "terminal_status", rejectedBy: "provider" });
  expect(metadata?.reason).toStartWith("Content policy violation for prompt");
  expect(metadata?.reason).not.toContain(prompt);
  expect(metadata?.reason).not.toContain("secret-signature");
});

test("generateVideo gives no reason for a failed job that names none", async () => {
  globalThis.fetch = mock(async (url: string | URL | Request) => {
    const urlString = typeof url === "string" ? url : url.toString();
    if (urlString === "https://openrouter.ai/api/v1/videos") return jsonResponse(SUBMIT_RESPONSE, 202);
    return jsonResponse({ ...SUBMIT_RESPONSE, status: "failed" });
  }) as unknown as typeof globalThis.fetch;

  let caught: unknown;
  try {
    await generateVideo({ prompt: "test" }, TEST_CONFIG);
  } catch (error) {
    caught = error;
  }

  const metadata = getVideoGenerationFailureMetadata(caught);
  expect(metadata).toMatchObject({ stage: "poll", category: "terminal_status", rejectedBy: "provider" });
  expect(metadata).not.toHaveProperty("reason");
});

test("generateVideo rejects a non-video content type before returning bytes", async () => {
  globalThis.fetch = mock(async (url: string | URL | Request) => {
    const urlString = typeof url === "string" ? url : url.toString();
    if (urlString === "https://openrouter.ai/api/v1/videos") return jsonResponse(SUBMIT_RESPONSE, 202);
    if (urlString === "https://openrouter.ai/api/v1/videos/job-abc123") return jsonResponse(COMPLETED_RESPONSE);
    return new Response(VALID_MP4_BYTES, { status: 200, headers: { "Content-Type": "text/html" } });
  }) as unknown as typeof globalThis.fetch;

  let caught: unknown;
  try {
    await generateVideo({ prompt: "test" }, TEST_CONFIG);
  } catch (error) {
    caught = error;
  }

  expect(getVideoGenerationFailureMetadata(caught)).toEqual({
    stage: "download",
    category: "invalid_content",
    httpStatus: 200,
    jobIdPresent: true,
    jobId: "job-abc123",
    submitCount: 1,
    pollCount: 1,
  });
});

test("generateVideo rejects video/mp4 bytes without an MP4 ftyp box", async () => {
  globalThis.fetch = mock(async (url: string | URL | Request) => {
    const urlString = typeof url === "string" ? url : url.toString();
    if (urlString === "https://openrouter.ai/api/v1/videos") return jsonResponse(SUBMIT_RESPONSE, 202);
    if (urlString === "https://openrouter.ai/api/v1/videos/job-abc123") return jsonResponse(COMPLETED_RESPONSE);
    return videoResponse(new TextEncoder().encode("not an mp4"));
  }) as unknown as typeof globalThis.fetch;

  await expect(generateVideo({ prompt: "test" }, TEST_CONFIG)).rejects.toThrow(
    "OpenRouter video content was not a valid MP4",
  );
});

test("saveVideoData rejects invalid MP4 bytes before persistence", async () => {
  await expect(
    saveVideoData(new TextEncoder().encode("not an mp4"), "https://example.com/video", {
      storageDir: "/path/that/must/not/be-written",
      baseUrl: "videos",
    }),
  ).rejects.toThrow("Video data was not a valid MP4");
});

test("generateVideo rejects unsupported model input before submit with safe metadata", async () => {
  let submitCount = 0;
  globalThis.fetch = mock(async () => {
    submitCount++;
    return new Response("should not be called", { status: 500 });
  }) as unknown as typeof globalThis.fetch;

  let caught: unknown;
  try {
    await generateVideo(
      { prompt: "test", referenceImageUrls: ["data:image/png;base64,dGVzdA=="] },
      { ...TEST_CONFIG, model: "google/veo-3.1-fast" },
    );
  } catch (error) {
    caught = error;
  }

  expect(getVideoGenerationFailureMetadata(caught)).toEqual({
    stage: "resolve_input",
    category: "invalid_input",
    httpStatus: undefined,
    jobIdPresent: false,
    submitCount: 0,
    pollCount: 0,
  });
  expect(submitCount).toBe(0);
});

async function videoFailure(fetchImpl: (url: string, init?: RequestInit) => Response): Promise<unknown> {
  globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) =>
    fetchImpl(typeof url === "string" ? url : url.toString(), init),
  ) as unknown as typeof globalThis.fetch;
  return generateVideo({ prompt: "test" }, TEST_CONFIG).then(
    () => undefined,
    (error: unknown) => error,
  );
}

test("generateVideo names a 200 HTML page on submit as a malformed response", async () => {
  const caught = await videoFailure(
    () =>
      new Response("<!DOCTYPE html><html><head><title>Sign in</title></head></html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      }),
  );

  expect((caught as Error).message).toContain("HTTP 200 with an HTML page (text/html)");
  expect((caught as Error).message).not.toContain("<!DOCTYPE");
  expect(getVideoGenerationFailureMetadata(caught)).toMatchObject({
    stage: "submit",
    category: "malformed_response",
    httpStatus: 200,
  });
});

test("generateVideo names a 200 HTML page on poll as a malformed response", async () => {
  const caught = await videoFailure((_url, init) =>
    init?.method === "POST"
      ? jsonResponse(SUBMIT_RESPONSE)
      : new Response("<!DOCTYPE html><html><head><title>Sign in</title></head></html>", {
          status: 200,
          headers: { "Content-Type": "text/html" },
        }),
  );

  expect((caught as Error).message).toContain("HTTP 200 with an HTML page (text/html)");
  expect((caught as Error).message).not.toContain("<!DOCTYPE");
  expect(getVideoGenerationFailureMetadata(caught)).toMatchObject({
    stage: "poll",
    category: "malformed_response",
    httpStatus: 200,
  });
});

function submitConnectionReset(): Error {
  return Object.assign(new TypeError("The socket connection was closed unexpectedly."), { code: "ECONNRESET" });
}

test("generateVideo retries a brokered submit whose held answer was lost, once and under the same request key", async () => {
  const submitKeys: (string | null)[] = [];
  const submitMethods: (string | undefined)[] = [];
  globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
    const urlString = typeof url === "string" ? url : url.toString();
    if (urlString === "https://studio.example.test/proxy/openrouter/api/v1/videos") {
      submitKeys.push(new Headers(init?.headers).get("x-studio-media-request-key"));
      submitMethods.push(init?.method);
      if (submitKeys.length === 1) {
        // The broker confirmed it holds the key, then the answer was cut.
        const cut = new ReadableStream<Uint8Array>({
          pull: (controller) => controller.error(submitConnectionReset()),
        });
        return new Response(cut, { status: 200, headers: { "x-studio-media-request-key-held": "1" } });
      }
      return jsonResponse(SUBMIT_RESPONSE);
    }
    if (urlString.endsWith("/videos/job-abc123")) return jsonResponse(COMPLETED_RESPONSE);
    if (urlString.includes("/content")) return videoResponse();
    return new Response("unexpected url", { status: 500 });
  }) as unknown as typeof globalThis.fetch;

  const result = await generateVideo({ prompt: "test" }, BROKER_TEST_CONFIG);

  expect(result.job_id).toBe("job-abc123");
  expect(submitKeys).toHaveLength(2);
  expect(submitKeys[0]).toMatch(/^[0-9a-f-]{36}$/);
  expect(submitKeys[1]).toBe(submitKeys[0]);
  // The second ask is a bodiless replay request, never a second paid submit.
  expect(submitMethods).toEqual(["POST", "GET"]);
});

test("generateVideo asks a briefly unavailable broker again with a replay request, never a second submit", async () => {
  const submitMethods: (string | undefined)[] = [];
  globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
    const urlString = typeof url === "string" ? url : url.toString();
    if (urlString === "https://studio.example.test/proxy/openrouter/api/v1/videos") {
      submitMethods.push(init?.method);
      if (submitMethods.length === 1) {
        const cut = new ReadableStream<Uint8Array>({
          pull: (controller) => controller.error(submitConnectionReset()),
        });
        return new Response(cut, { status: 200, headers: { "x-studio-media-request-key-held": "1" } });
      }
      if (submitMethods.length === 2) {
        return jsonResponse({ error: { code: "MEDIA_REPLAY_UNAVAILABLE" } }, 503);
      }
      return jsonResponse(SUBMIT_RESPONSE);
    }
    if (urlString.endsWith("/videos/job-abc123")) return jsonResponse(COMPLETED_RESPONSE);
    if (urlString.includes("/content")) return videoResponse();
    return new Response("unexpected url", { status: 500 });
  }) as unknown as typeof globalThis.fetch;

  const result = await generateVideo({ prompt: "test" }, BROKER_TEST_CONFIG);

  expect(result.job_id).toBe("job-abc123");
  expect(submitMethods).toEqual(["POST", "GET", "GET"]);
});

test("generateVideo asks with a replay request, never a second submit, once the broker says the key is in progress", async () => {
  const submitMethods: (string | undefined)[] = [];
  globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
    const urlString = typeof url === "string" ? url : url.toString();
    if (urlString === "https://studio.example.test/proxy/openrouter/api/v1/videos") {
      submitMethods.push(init?.method);
      if (submitMethods.length === 1) return jsonResponse({ error: { code: "MEDIA_REQUEST_IN_PROGRESS" } }, 409);
      return jsonResponse(SUBMIT_RESPONSE);
    }
    if (urlString.endsWith("/videos/job-abc123")) return jsonResponse(COMPLETED_RESPONSE);
    if (urlString.includes("/content")) return videoResponse();
    return new Response("unexpected url", { status: 500 });
  }) as unknown as typeof globalThis.fetch;

  const result = await generateVideo({ prompt: "test" }, BROKER_TEST_CONFIG);

  expect(result.job_id).toBe("job-abc123");
  expect(submitMethods).toEqual(["POST", "GET"]);
});

test("generateVideo never submits again when a broker without the contract refuses the replay request", async () => {
  const submitMethods: (string | undefined)[] = [];
  globalThis.fetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
    submitMethods.push(init?.method);
    if (submitMethods.length === 1) {
      const cut = new ReadableStream<Uint8Array>({
        pull: (controller) => controller.error(submitConnectionReset()),
      });
      return new Response(cut, { status: 200, headers: { "x-studio-media-request-key-held": "1" } });
    }
    return new Response("media method or path not allowed", { status: 403 });
  }) as unknown as typeof globalThis.fetch;

  await expect(generateVideo({ prompt: "test" }, BROKER_TEST_CONFIG)).rejects.toThrow(
    "Video provider outcome is unknown",
  );
  expect(submitMethods).toEqual(["POST", "GET"]);
});

test("generateVideo never resubmits a lost submit the broker never confirmed holding", async () => {
  let submitCount = 0;
  globalThis.fetch = mock(async () => {
    submitCount++;
    throw submitConnectionReset();
  }) as unknown as typeof globalThis.fetch;

  await expect(generateVideo({ prompt: "test" }, BROKER_TEST_CONFIG)).rejects.toThrow(
    "Video provider outcome is unknown",
  );
  expect(submitCount).toBe(1);
});

test("generateVideo never resubmits a lost direct OpenRouter submit", async () => {
  let submitCount = 0;
  globalThis.fetch = mock(async () => {
    submitCount++;
    throw submitConnectionReset();
  }) as unknown as typeof globalThis.fetch;

  await expect(generateVideo({ prompt: "test" }, TEST_CONFIG)).rejects.toThrow("Video provider outcome is unknown");
  expect(submitCount).toBe(1);
});

test("a poll that runs out of time names the provider job it stopped waiting for", async () => {
  let pollCount = 0;
  globalThis.fetch = mock(async (url: string | URL | Request) => {
    const urlString = typeof url === "string" ? url : url.toString();
    if (urlString === "https://openrouter.ai/api/v1/videos") return jsonResponse(SUBMIT_RESPONSE, 202);
    if (urlString === "https://openrouter.ai/api/v1/videos/job-abc123") {
      pollCount++;
      return jsonResponse({ ...SUBMIT_RESPONSE, status: "in_progress" });
    }
    return new Response("unexpected url", { status: 500 });
  }) as unknown as typeof globalThis.fetch;

  let caught: unknown;
  try {
    await generateVideo({ prompt: "test" }, { ...TEST_CONFIG, timeoutMs: 60 });
  } catch (error) {
    caught = error;
  }

  expect(getVideoGenerationFailureMetadata(caught)).toMatchObject({
    stage: "poll",
    category: "timeout",
    jobIdPresent: true,
    jobId: "job-abc123",
    submitCount: 1,
  });
  expect(pollCount).toBeGreaterThan(0);
});

test("generateVideo collects a named job by polling and downloading it, never submitting", async () => {
  const contentUrl = "https://openrouter.ai/api/v1/videos/job-abc123/content?index=0";
  const calls: Array<{ method: string; url: string }> = [];
  globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
    const urlString = typeof url === "string" ? url : url.toString();
    calls.push({ method: init?.method ?? "GET", url: urlString });
    if (urlString === "https://openrouter.ai/api/v1/videos/job-abc123") return jsonResponse(COMPLETED_RESPONSE);
    if (urlString === contentUrl) return videoResponse();
    return new Response("unexpected url", { status: 500 });
  }) as unknown as typeof globalThis.fetch;

  const result = await generateVideo({ prompt: "test" }, TEST_CONFIG, "job-abc123");

  expect(calls.some((call) => call.method === "POST")).toBe(false);
  expect(calls.map((call) => call.url)).toEqual(["https://openrouter.ai/api/v1/videos/job-abc123", contentUrl]);
  expect(result).toMatchObject({ job_id: "job-abc123", cost_usd: 0.85, submit_count: 0, poll_count: 1 });
  expect(result.video_data.byteLength).toBe(VALID_MP4_BYTES.byteLength);
});

test("a collected job id is one path segment in direct and brokered mode", async () => {
  const jobId = "job/../../keys?x=1";
  const encoded = encodeURIComponent(jobId);
  const urls: string[] = [];
  globalThis.fetch = mock(async (url: string | URL | Request) => {
    const urlString = typeof url === "string" ? url : url.toString();
    urls.push(urlString);
    return jsonResponse({ ...SUBMIT_RESPONSE, id: "job-other", status: "in_progress" });
  }) as unknown as typeof globalThis.fetch;

  for (const config of [TEST_CONFIG, BROKER_TEST_CONFIG]) {
    await generateVideo({ prompt: "test" }, config, jobId).catch(() => undefined);
  }

  expect(urls).toEqual([
    `https://openrouter.ai/api/v1/videos/${encoded}`,
    `https://studio.example.test/proxy/openrouter/api/v1/videos/${encoded}`,
  ]);
});

test("generateVideo refuses an empty or dot job id to collect before any request", async () => {
  let requests = 0;
  globalThis.fetch = mock(async () => {
    requests++;
    return new Response("unexpected", { status: 500 });
  }) as unknown as typeof globalThis.fetch;

  for (const jobId of ["", " ", ".", ".."]) {
    let caught: unknown;
    try {
      await generateVideo({ prompt: "test" }, TEST_CONFIG, jobId);
    } catch (error) {
      caught = error;
    }
    expect(getVideoGenerationFailureMetadata(caught)).toEqual({
      stage: "resolve_input",
      category: "invalid_input",
      httpStatus: undefined,
      jobIdPresent: false,
      submitCount: 0,
      pollCount: 0,
    });
  }
  expect(requests).toBe(0);
});
