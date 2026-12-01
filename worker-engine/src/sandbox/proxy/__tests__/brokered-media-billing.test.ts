import { describe, expect, test } from "bun:test";
import type { BrokeredMediaCharge } from "../brokered-media-usage.ts";
import { handleOpenRouterProxy, type ObserveBrokeredMediaSpend } from "../handler.ts";
import { issueSandboxToken, revokeSandboxToken } from "../tokens.ts";

const SESSION_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeee01";
const TURN_ID = "11111111-2222-4333-8444-555555555555";
const IMAGE_MODEL = "google/gemini-3-pro-image";
const VIDEO_MODEL = "google/veo-3.1-lite";

interface ObservedSpend {
  sessionId: string;
  charge: BrokeredMediaCharge;
}

function collector(): { observed: ObservedSpend[]; observe: ObserveBrokeredMediaSpend } {
  const observed: ObservedSpend[] = [];
  return { observed, observe: (input) => observed.push(input) };
}

async function proxy(input: {
  token: string;
  method: string;
  path: string;
  body?: unknown;
  upstream: () => Response;
  observe: ObserveBrokeredMediaSpend;
}): Promise<Response> {
  const request = new Request(`https://worker.example.com/proxy/openrouter${input.path}`, {
    method: input.method,
    headers: { Authorization: `Bearer ${input.token}`, "Content-Type": "application/json" },
    ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
  });
  return handleOpenRouterProxy(request, {
    upstreamFetch: async () => input.upstream(),
    getApiKey: () => "real-upstream-key",
    admitSandboxLlmRequest: async () => true,
    resolveOpenRouterMediaPolicy: async () => ({ kind: "standard", videoAllowed: true }),
    admitOpenRouterImageRequest: async () => ({ admitted: true }),
    observeBrokeredMediaSpend: input.observe,
    openRouterImageModelIds: [IMAGE_MODEL],
    openRouterVideoModelIds: [VIDEO_MODEL],
  });
}

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

describe("brokered media billing observation", () => {
  test("records what the upstream charged for a generated image, and passes the bytes through untouched", async () => {
    const token = issueSandboxToken("sandbox-media-image", SESSION_ID, "openrouter.image", TURN_ID);
    const { observed, observe } = collector();
    const upstreamBody = {
      model: IMAGE_MODEL,
      choices: [{ message: { images: [{ image_url: { url: "data:image/png;base64,AAAA" } }] } }],
      usage: { prompt_tokens: 24, completion_tokens: 0, cost: 0.037 },
    };
    try {
      const response = await proxy({
        token,
        method: "POST",
        path: "/api/v1/chat/completions",
        body: { model: IMAGE_MODEL, modalities: ["image", "text"], messages: [] },
        upstream: () => jsonResponse(upstreamBody),
        observe,
      });

      expect(await response.json()).toEqual(upstreamBody);
      expect(observed).toHaveLength(1);
      expect(observed[0]?.sessionId).toBe(SESSION_ID);
      expect(observed[0]?.charge).toMatchObject({ kind: "image_gen", model: IMAGE_MODEL, costUsd: 0.037 });
      expect(observed[0]?.charge.occurrenceId).toMatch(/^img_/);
    } finally {
      await revokeSandboxToken(token);
    }
  });

  test("gives two image requests two charge identities so neither settles the other", async () => {
    const token = issueSandboxToken("sandbox-media-twice", SESSION_ID, "openrouter.image", TURN_ID);
    const { observed, observe } = collector();
    const upstream = () => jsonResponse({ model: IMAGE_MODEL, usage: { prompt_tokens: 4, cost: 0.02 } });
    const body = { model: IMAGE_MODEL, modalities: ["image", "text"], messages: [] };
    try {
      for (let i = 0; i < 2; i++) {
        const response = await proxy({
          token,
          method: "POST",
          path: "/api/v1/chat/completions",
          body,
          upstream,
          observe,
        });
        await response.text();
      }

      expect(observed).toHaveLength(2);
      expect(observed[0]?.charge.occurrenceId).not.toBe(observed[1]?.charge.occurrenceId);
    } finally {
      await revokeSandboxToken(token);
    }
  });

  test("records a completed video under its provider job id, and nothing for submit or polling", async () => {
    const token = issueSandboxToken("sandbox-media-video", SESSION_ID, "openrouter.image", TURN_ID);
    const { observed, observe } = collector();
    try {
      const submit = await proxy({
        token,
        method: "POST",
        path: "/api/v1/videos",
        body: { model: VIDEO_MODEL, prompt: "a flower opening" },
        upstream: () => jsonResponse({ id: "job-9", polling_url: "videos/job-9", status: "queued" }),
        observe,
      });
      await submit.text();
      expect(observed).toEqual([]);

      const pending = await proxy({
        token,
        method: "GET",
        path: "/api/v1/videos/job-9",
        upstream: () => jsonResponse({ id: "job-9", status: "processing", model: VIDEO_MODEL }),
        observe,
      });
      await pending.text();
      expect(observed).toEqual([]);

      const completed = await proxy({
        token,
        method: "GET",
        path: "/api/v1/videos/job-9",
        upstream: () => jsonResponse({ id: "job-9", status: "completed", model: VIDEO_MODEL, usage: { cost: 1.4 } }),
        observe,
      });
      await completed.text();

      expect(observed).toHaveLength(1);
      expect(observed[0]?.charge).toEqual({
        occurrenceId: "vid_job-9",
        kind: "video_gen",
        model: VIDEO_MODEL,
        costUsd: 1.4,
      });
    } finally {
      await revokeSandboxToken(token);
    }
  });

  test("records nothing for a failed upstream media request", async () => {
    const token = issueSandboxToken("sandbox-media-failed", SESSION_ID, "openrouter.image", TURN_ID);
    const { observed, observe } = collector();
    try {
      const response = await proxy({
        token,
        method: "POST",
        path: "/api/v1/chat/completions",
        body: { model: IMAGE_MODEL, modalities: ["image", "text"], messages: [] },
        upstream: () =>
          new Response(JSON.stringify({ error: { message: "upstream refused" } }), {
            status: 402,
            headers: { "Content-Type": "application/json" },
          }),
        observe,
      });
      await response.text();

      expect(observed).toEqual([]);
    } finally {
      await revokeSandboxToken(token);
    }
  });

  test("records nothing for a model capability lookup", async () => {
    const token = issueSandboxToken("sandbox-media-models", SESSION_ID, "openrouter.image", TURN_ID);
    const { observed, observe } = collector();
    try {
      const response = await proxy({
        token,
        method: "GET",
        path: "/api/v1/models",
        upstream: () => jsonResponse({ data: [{ id: IMAGE_MODEL }], usage: { cost: 5 } }),
        observe,
      });
      await response.text();

      expect(observed).toEqual([]);
    } finally {
      await revokeSandboxToken(token);
    }
  });
});
