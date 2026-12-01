import { describe, expect, test } from "bun:test";
import { RUNTIME_PROXY_TURN_ID_HEADER } from "@/runtime/runtime-wire.ts";
import { handleOpenRouterProxy, RUNTIME_PROXY_SESSION_ID_HEADER } from "../handler.ts";
import { createOpenRouterImageAdmissionHook, OpenRouterMediaPolicyError } from "../openrouter-image-admission.ts";
import { issueSandboxToken, revokeSandboxToken } from "../tokens.ts";

const SESSION_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const TURN_ID = "11111111-2222-4333-8444-555555555555";

describe("server-owned OpenRouter image admission", () => {
  test("mounts the existing host-observed occurrence seam", async () => {
    await expect(
      createOpenRouterImageAdmissionHook()({
        sandboxName: "chat-task",
        sessionId: SESSION_ID,
        turnId: TURN_ID,
        imageOccurrenceId: "imgocc_v1_server-owned",
        model: "google/gemini-3.1-flash-lite-image",
        imageCount: 1,
      }),
    ).resolves.toEqual({ admitted: true });
  });

  test("blocks direct Cursor video submit and reads while standard video and shared generation lookup remain available", async () => {
    const token = issueSandboxToken("sandbox-cursor-video", SESSION_ID, "openrouter.image", TURN_ID);
    const request = (bearer: string, runtime = false) =>
      new Request("https://worker.example.com/proxy/openrouter/api/v1/videos", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${bearer}`,
          "Content-Type": "application/json",
          ...(runtime
            ? {
                [RUNTIME_PROXY_SESSION_ID_HEADER]: SESSION_ID,
                [RUNTIME_PROXY_TURN_ID_HEADER]: TURN_ID,
              }
            : {}),
        },
        body: JSON.stringify({ model: "google/veo-3.1-lite", prompt: "video" }),
      });
    let upstreamCalls = 0;
    const shared = {
      admitSandboxLlmRequest: async () => true,
      upstreamFetch: async () => {
        upstreamCalls += 1;
        return new Response("ok");
      },
      getApiKey: () => "real-key",
    };
    try {
      expect(
        (
          await handleOpenRouterProxy(request(token), {
            ...shared,
            resolveOpenRouterMediaPolicy: async () => ({ kind: "standard", videoAllowed: false }),
          })
        ).status,
      ).toBe(403);
      for (const path of ["/api/v1/videos/job-1", "/api/v1/videos/job-1/content"]) {
        expect(
          (
            await handleOpenRouterProxy(
              new Request(`https://worker.example.com/proxy/openrouter${path}`, {
                headers: { Authorization: `Bearer ${token}` },
              }),
              {
                ...shared,
                resolveOpenRouterMediaPolicy: async () => ({ kind: "standard", videoAllowed: false }),
              },
            )
          ).status,
        ).toBe(403);
      }
      expect(upstreamCalls).toBe(0);
      expect(
        (
          await handleOpenRouterProxy(
            new Request("https://worker.example.com/proxy/openrouter/api/v1/generation?id=gen-image", {
              headers: { Authorization: `Bearer ${token}` },
            }),
            {
              ...shared,
              resolveOpenRouterMediaPolicy: async () => ({ kind: "standard", videoAllowed: false }),
            },
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await handleOpenRouterProxy(request("rt_cursor", true), {
            ...shared,
            resolveOpenRouterMediaPolicy: async () => ({ kind: "standard", videoAllowed: false }),
            verifyRuntimeToken: async () => ({
              ok: true,
              tokenId: crypto.randomUUID(),
              serverId: crypto.randomUUID(),
              teamId: crypto.randomUUID(),
              projectId: null,
              sessionId: SESSION_ID,
            }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await handleOpenRouterProxy(request(token), {
            ...shared,
            resolveOpenRouterMediaPolicy: async () => ({ kind: "standard", videoAllowed: true }),
          })
        ).status,
      ).toBe(200);
      for (const path of ["/api/v1/videos/job-1", "/api/v1/videos/job-1/content", "/api/v1/generation?id=gen-1"]) {
        expect(
          (
            await handleOpenRouterProxy(
              new Request(`https://worker.example.com/proxy/openrouter${path}`, {
                headers: { Authorization: `Bearer ${token}` },
              }),
              {
                ...shared,
                resolveOpenRouterMediaPolicy: async () => ({ kind: "standard", videoAllowed: true }),
              },
            )
          ).status,
        ).toBe(200);
      }
      expect(upstreamCalls).toBe(5);
    } finally {
      revokeSandboxToken(token);
    }
  });

  test("a runtime media request still admits its header-carried turn before the media policy", async () => {
    const admitted: Array<{ sessionId: string; turnId: string }> = [];
    let policyCalls = 0;
    const send = (admit: boolean) =>
      handleOpenRouterProxy(
        new Request("https://worker.example.com/proxy/openrouter/api/v1/videos", {
          method: "POST",
          headers: {
            Authorization: "Bearer rt_media",
            "Content-Type": "application/json",
            [RUNTIME_PROXY_SESSION_ID_HEADER]: SESSION_ID,
            [RUNTIME_PROXY_TURN_ID_HEADER]: TURN_ID,
          },
          body: JSON.stringify({ model: "google/veo-3.1-lite", prompt: "video" }),
        }),
        {
          getApiKey: () => "real-key",
          upstreamFetch: async () => new Response("ok"),
          verifyRuntimeToken: async () => ({
            ok: true,
            tokenId: crypto.randomUUID(),
            serverId: crypto.randomUUID(),
            teamId: crypto.randomUUID(),
            projectId: null,
            sessionId: SESSION_ID,
          }),
          admitSandboxLlmRequest: async (input) => {
            admitted.push({ sessionId: input.sessionId, turnId: input.turnId });
            return admit;
          },
          resolveOpenRouterMediaPolicy: async () => {
            policyCalls += 1;
            return { kind: "standard", videoAllowed: true };
          },
        },
      );

    expect((await send(true)).status).toBe(200);
    expect((await send(false)).status).toBe(403);
    expect(admitted).toEqual([
      { sessionId: SESSION_ID, turnId: TURN_ID },
      { sessionId: SESSION_ID, turnId: TURN_ID },
    ]);
    // A refused admission never reaches the media policy or upstream.
    expect(policyCalls).toBe(1);
  });

  test("rejects unsupported OpenRouter media methods and paths before policy or upstream", async () => {
    const token = issueSandboxToken("sandbox-media-methods", SESSION_ID, "openrouter.image", TURN_ID);
    let policyCalls = 0;
    let upstreamCalls = 0;
    const deps = {
      admitSandboxLlmRequest: async () => true,
      resolveOpenRouterMediaPolicy: async () => {
        policyCalls += 1;
        return { kind: "standard" as const, videoAllowed: true };
      },
      upstreamFetch: async () => {
        upstreamCalls += 1;
        return new Response("unsafe");
      },
      getApiKey: () => "real-key",
    };
    try {
      for (const [method, path] of [
        ["POST", "/api/v1/models"],
        ["DELETE", "/api/v1/videos/job-1"],
        ["PATCH", "/api/v1/generation"],
        ["POST", "/api/v1/chat/completions/extra"],
      ] as const) {
        const response = await handleOpenRouterProxy(
          new Request(`https://worker.example.com/proxy/openrouter${path}`, {
            method,
            headers: { Authorization: `Bearer ${token}` },
          }),
          deps,
        );
        expect(response.status).toBe(403);
      }
      expect(policyCalls).toBe(0);
      expect(upstreamCalls).toBe(0);
    } finally {
      revokeSandboxToken(token);
    }
  });

  test("checks model allowlist and durable authority before media occurrence or upstream", async () => {
    const token = issueSandboxToken("sandbox-cursor-order", SESSION_ID, "openrouter.image", TURN_ID);
    let policyCalls = 0;
    let occurrenceCalls = 0;
    let upstreamCalls = 0;
    const request = (model: string) =>
      new Request("https://worker.example.com/proxy/openrouter/api/v1/chat/completions", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model, messages: [] }),
      });
    const deps = {
      admitSandboxLlmRequest: async () => true,
      resolveOpenRouterMediaPolicy: async () => {
        policyCalls += 1;
        throw new OpenRouterMediaPolicyError(403, "denied", "Denied.");
      },
      admitOpenRouterImageRequest: async () => {
        occurrenceCalls += 1;
        return { admitted: true as const };
      },
      upstreamFetch: async () => {
        upstreamCalls += 1;
        return new Response("unsafe");
      },
      getApiKey: () => "real-key",
    };
    try {
      expect((await handleOpenRouterProxy(request("not/allowlisted"), deps)).status).toBe(403);
      expect(policyCalls).toBe(0);
      expect((await handleOpenRouterProxy(request("google/gemini-3.1-flash-image"), deps)).status).toBe(403);
      expect(policyCalls).toBe(1);
      expect(occurrenceCalls).toBe(0);
      expect(upstreamCalls).toBe(0);
    } finally {
      revokeSandboxToken(token);
    }
  });
});

for (const model of ["openai/gpt-image-2.5-sunburst", "openai/gpt-image-2.5-flare"]) {
  test(`Images API ${model} preserves admission and host-observed billing`, async () => {
    const token = issueSandboxToken(`images-api-${model}`, SESSION_ID, "openrouter.image", TURN_ID);
    const charges: unknown[] = [];
    let admitted = 0;
    let upstream = 0;
    const request = (requestModel = model, suffix = "") =>
      new Request(`https://worker.example.com/proxy/openrouter/api/v1/images${suffix}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: requestModel, prompt: "fox", n: 1 }),
      });
    const deps = {
      getApiKey: () => "test-key",
      admitSandboxLlmRequest: async () => true,
      resolveOpenRouterMediaPolicy: async () => ({ kind: "standard" as const, videoAllowed: true }),
      admitOpenRouterImageRequest: async () => {
        admitted += 1;
        return { admitted: true as const };
      },
      upstreamFetch: async () => {
        upstream += 1;
        return Response.json({
          created: 1788916368,
          data: [{ b64_json: "AAAA" }],
          usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3, cost: 0.12 },
        });
      },
      observeBrokeredMediaSpend: (event: unknown) => {
        charges.push(event);
      },
    };
    try {
      const response = await handleOpenRouterProxy(request(), deps);
      expect(response.status).toBe(200);
      await response.text();
      expect(admitted).toBe(1);
      expect(charges).toEqual([
        expect.objectContaining({
          sessionId: SESSION_ID,
          turnId: TURN_ID,
          charge: expect.objectContaining({ model, costUsd: 0.12, kind: "image_gen" }),
        }),
      ]);
      expect((await handleOpenRouterProxy(request("bytedance/seedance-2.5"), deps)).status).toBe(403);
      expect((await handleOpenRouterProxy(request(model, "/anything"), deps)).status).toBe(403);
      expect(
        (await handleOpenRouterProxy(request(), { ...deps, resolveOpenRouterMediaPolicy: undefined })).status,
      ).toBe(503);
      expect(upstream).toBe(1);
    } finally {
      revokeSandboxToken(token);
    }
  });
}
