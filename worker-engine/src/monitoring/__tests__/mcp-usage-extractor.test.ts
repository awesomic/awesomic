/**
 * Tests for the MCP tool-result cost extractor — the bridge that carries the
 * real OpenRouter cost (image / video / embedding generation runs in a separate
 * MCP subprocess with no DB access) back into the worker's cost aggregator.
 */

import { describe, expect, test } from "bun:test";
import {
  BROKERED_MCP_MEDIA_USAGE_KEY_PREFIX,
  brokeredMcpMediaUsageIdempotencyKey,
  createMcpUsageExtractor,
  createMcpVideoFailureExtractor,
  MCP_MEDIA_USAGE_KEY_PREFIX,
  mcpMediaUsageIdempotencyKey,
  videoGenerationFailureEventFields,
  videoUsagePersistenceFailureEventFields,
} from "../mcp-usage-extractor.ts";

function toolUse(toolUseId: string, toolName: string, input: Record<string, unknown> = {}) {
  return { content: { type: "tool_use", toolName, toolUseId, input } } as never;
}
function toolResult(toolUseId: string, output: unknown, isError = false) {
  return { content: { type: "tool_result", toolUseId, output, isError } } as never;
}
function mcpText(obj: unknown) {
  return [{ type: "text", text: JSON.stringify(obj) }];
}

describe("createMcpUsageExtractor", () => {
  test("extracts a single generate_image cost (provider-reported)", () => {
    const ex = createMcpUsageExtractor();
    expect(ex.observe(toolUse("t1", "mcp__imagegen__generate_image"))).toEqual([]);
    const out = ex.observe(toolResult("t1", mcpText({ model: "google/gemini-3.1-flash-image", cost_usd: 0.039 })));
    expect(out).toEqual([{ model: "google/gemini-3.1-flash-image", costUsd: 0.039, type: "image_gen" }]);
  });

  test("extracts one entry per variant in a batch", () => {
    const ex = createMcpUsageExtractor();
    ex.observe(toolUse("t2", "mcp__imagegen__generate_image"));
    const out = ex.observe(
      toolResult(
        "t2",
        mcpText({
          model: "google/gemini-3.1-flash-image",
          variants: [{ cost_usd: 0.04 }, { cost_usd: 0.05 }],
          total_cost_usd: 0.09,
        }),
      ),
    );
    expect(out).toHaveLength(2);
    expect(out.map((u) => u.costUsd)).toEqual([0.04, 0.05]);
    expect(out.every((u) => u.type === "image_gen")).toBe(true);
  });

  test("preserves batch count only for object variants and invents no non-object outputs", () => {
    const ex = createMcpUsageExtractor({ imageFallbackUsd: 0.05 });
    ex.observe(toolUse("t-mixed-shapes", "mcp__imagegen__generate_image"));
    expect(
      ex.observe(
        toolResult(
          "t-mixed-shapes",
          mcpText({
            model: "mixed-shape-model",
            variants: [{ image_url: "secret" }, null, "invalid", 17, ["not", "an", "output"]],
          }),
        ),
      ),
    ).toEqual([{ model: "mixed-shape-model", costUsd: 0.05, type: "image_gen", fallback: true }]);

    ex.observe(toolUse("t-invalid-shapes", "mcp__imagegen__generate_image"));
    expect(
      ex.observe(
        toolResult(
          "t-invalid-shapes",
          mcpText({
            model: "invalid-shape-model",
            variants: [null, "invalid", 17, ["not", "an", "output"]],
          }),
        ),
      ),
    ).toEqual([]);
  });

  test("classifies generate_video as video_gen", () => {
    const ex = createMcpUsageExtractor();
    ex.observe(toolUse("t3", "mcp__imagegen__generate_video"));
    const out = ex.observe(toolResult("t3", mcpText({ model: "google/veo-3.1-lite", cost_usd: 0.8 })));
    expect(out).toEqual([
      {
        model: "google/veo-3.1-lite",
        costUsd: 0.8,
        type: "video_gen",
        toolUseId: "t3",
        toolName: "mcp__imagegen__generate_video",
        costSource: "provider",
        jobIdPresent: false,
        submitCount: 1,
        pollCount: 0,
      },
    ]);
  });

  test("pins the stable media usage idempotency key", () => {
    expect(MCP_MEDIA_USAGE_KEY_PREFIX).toBe("mcp_media:");
    expect(mcpMediaUsageIdempotencyKey("session-1", "tool-1")).toBe("mcp_media:session-1:tool-1");
    expect(BROKERED_MCP_MEDIA_USAGE_KEY_PREFIX).toBe("mcp_media:broker:");
    expect(brokeredMcpMediaUsageIdempotencyKey("session-1", "turn-1", "host-1")).toBe(
      "mcp_media:broker:session-1:turn-1:host-1",
    );
    expect(mcpMediaUsageIdempotencyKey("session-1", "turn-1:host-1")).not.toContain("mcp_media:broker:");
  });

  test("carries the persisted tool-use occurrence and cost provenance for idempotent video billing", () => {
    const ex = createMcpUsageExtractor({ videoFallbackUsd: 1 });
    ex.observe(toolUse("video-tool-1", "mcp__imagegen__generate_video"));

    const providerUsage = ex.observe(
      toolResult(
        "video-tool-1",
        mcpText({
          model: "bytedance/seedance-2.0-fast",
          openrouter_job_id: "job-1",
          submit_count: 1,
          poll_count: 2,
          cost_usd: 0.42,
        }),
      ),
    );

    expect(providerUsage[0]).toMatchObject({
      toolUseId: "video-tool-1",
      toolName: "mcp__imagegen__generate_video",
      costSource: "provider",
      jobIdPresent: true,
      submitCount: 1,
      pollCount: 2,
      type: "video_gen",
    });
  });

  test("marks a completed video fallback as estimated instead of provider-reported", () => {
    const ex = createMcpUsageExtractor({ videoFallbackUsd: 1 });
    ex.observe(toolUse("video-tool-fallback", "mcp__imagegen__generate_video"));

    const usage = ex.observe(
      toolResult(
        "video-tool-fallback",
        mcpText({
          model: "bytedance/seedance-2.0-fast",
          openrouter_job_id: "job-2",
          video_id: "vid-2",
        }),
      ),
    );

    expect(usage[0]).toMatchObject({
      toolUseId: "video-tool-fallback",
      costSource: "local_estimate",
      fallback: true,
    });
  });

  test("classifies a non-image tool carrying a cost as token usage (embeddings)", () => {
    const ex = createMcpUsageExtractor();
    ex.observe(toolUse("t4", "mcp__templates__search_templates"));
    const out = ex.observe(
      toolResult("t4", mcpText({ embedding_model: "text-embedding-3-small", embedding_cost_usd: 0.0002 })),
    );
    expect(out).toEqual([{ model: "text-embedding-3-small", costUsd: 0.0002, type: "token" }]);
  });

  test("ignores tool results with no cost field", () => {
    const ex = createMcpUsageExtractor();
    ex.observe(toolUse("t5", "mcp__templates__search_templates"));
    expect(ex.observe(toolResult("t5", mcpText({ results: ["a", "b"] })))).toEqual([]);
  });

  test("ignores errored tool results", () => {
    const ex = createMcpUsageExtractor();
    ex.observe(toolUse("t6", "mcp__imagegen__generate_image"));
    expect(ex.observe(toolResult("t6", mcpText({ error: "refused" }), true))).toEqual([]);
  });

  test("ignores tool results without a preceding tool_use", () => {
    const ex = createMcpUsageExtractor();
    expect(ex.observe(toolResult("orphan", mcpText({ cost_usd: 1 })))).toEqual([]);
  });

  test("parses a raw string output (no MCP text-block wrapper)", () => {
    const ex = createMcpUsageExtractor();
    ex.observe(toolUse("t7", "mcp__imagegen__edit_image"));
    const out = ex.observe(toolResult("t7", JSON.stringify({ model: "m", cost_usd: 0.02 })));
    expect(out).toEqual([{ model: "m", costUsd: 0.02, type: "image_gen" }]);
  });

  test("parses Codex MCP result wrappers with JSON in output.content text blocks", () => {
    const ex = createMcpUsageExtractor({ imageFallbackUsd: 0.1 });
    ex.observe(toolUse("t-codex", "mcp__imagegen__generate_image"));

    const out = ex.observe(
      toolResult("t-codex", {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              url: "images/generated.png",
              model: "google/gemini-3.1-flash-image",
              cost_usd: 0.067235,
            }),
          },
        ],
        structured_content: null,
      }),
    );

    expect(out).toEqual([{ model: "google/gemini-3.1-flash-image", costUsd: 0.067235, type: "image_gen" }]);
  });

  test("falls back to a conservative cost when an image result omits cost (never silent $0)", () => {
    const ex = createMcpUsageExtractor({ imageFallbackUsd: 0.05, videoFallbackUsd: 1 });
    ex.observe(toolUse("t8", "mcp__imagegen__generate_image"));
    const out = ex.observe(toolResult("t8", mcpText({ model: "google/gemini-3.1-flash-image", image_id: "x" })));
    expect(out).toEqual([{ model: "google/gemini-3.1-flash-image", costUsd: 0.05, type: "image_gen", fallback: true }]);
  });
});

describe("createMcpVideoFailureExtractor", () => {
  test("emits one redacted structured failure for the paired generate_video result", () => {
    const ex = createMcpVideoFailureExtractor();
    expect(
      ex.observe(
        toolUse("video-failure-1", "mcp__imagegen__generate_video", {
          model: "bytedance/seedance-2.0-fast",
          prompt: "customer prompt must not be copied",
          first_frame: "data:image/png;base64,customer-bytes",
        }),
      ),
    ).toBeNull();

    const failure = ex.observe(
      toolResult(
        "video-failure-1",
        mcpText({
          error: "redacted transport failure",
          failure_stage: "poll",
          error_category: "transport",
          http_status: 503,
          provider_job_id_present: true,
          submit_count: 1,
          poll_count: 2,
          billing_recorded: false,
        }),
        true,
      ),
    );

    expect(failure).toEqual({
      toolName: "mcp__imagegen__generate_video",
      model: "bytedance/seedance-2.0-fast",
      failureStage: "poll",
      errorCategory: "transport",
      httpStatus: 503,
      providerJobIdPresent: true,
      submitCount: 1,
      pollCount: 2,
      billingRecorded: false,
    });
    expect(JSON.stringify(failure)).not.toContain("customer");
    expect(ex.observe(toolResult("video-failure-1", mcpText({ failure_stage: "poll" }), true))).toBeNull();
  });

  test("keeps who rejected a submit and re-sanitizes the reason it reads from the sandbox", () => {
    const ex = createMcpVideoFailureExtractor();
    ex.observe(toolUse("video-reject-1", "mcp__imagegen__generate_video", { model: "bytedance/seedance-2.5" }));

    const failure = ex.observe(
      toolResult(
        "video-reject-1",
        mcpText({
          error: "Video generation failed",
          failure_stage: "submit",
          error_category: "client_error",
          http_status: 400,
          rejected_by: "provider",
          reason: `may contain real person data:image/png;base64,customer-bytes Bearer sk-or-v1-0123456789abcdef ${"x".repeat(900)}`,
          provider_job_id_present: false,
          submit_count: 1,
          poll_count: 0,
          billing_recorded: false,
        }),
        true,
      ),
    );

    expect(failure).toMatchObject({ failureStage: "submit", httpStatus: 400, rejectedBy: "provider" });
    expect(failure?.reason?.startsWith("may contain real person")).toBe(true);
    expect(failure?.reason?.length).toBeLessThanOrEqual(300);
    expect(JSON.stringify(failure)).not.toContain("customer-bytes");
    expect(JSON.stringify(failure)).not.toContain("sk-or-v1");
  });

  test("drops an unknown rejection source and a non-string reason", () => {
    const ex = createMcpVideoFailureExtractor();
    ex.observe(toolUse("video-reject-2", "generate_video", { model: "bytedance/seedance-2.5" }));
    const failure = ex.observe(
      toolResult(
        "video-reject-2",
        mcpText({ failure_stage: "submit", error_category: "client_error", rejected_by: "someone", reason: 42 }),
        true,
      ),
    );

    expect(failure).not.toBeNull();
    expect(failure).not.toHaveProperty("rejectedBy");
    expect(failure).not.toHaveProperty("reason");
  });

  test("keeps a reason only for a rejection, not another stage's own reason code", () => {
    const ex = createMcpVideoFailureExtractor();
    ex.observe(toolUse("video-input-1", "generate_video", { model: "bytedance/seedance-2.5" }));
    const failure = ex.observe(
      toolResult(
        "video-input-1",
        mcpText({ failure_stage: "resolve_input", error_category: "invalid_input", reason: "outside_workspace" }),
        true,
      ),
    );

    expect(failure).toMatchObject({ failureStage: "resolve_input" });
    expect(failure).not.toHaveProperty("reason");
  });

  test("redacts the call's own prompt and first frame from a rejection reason", () => {
    const prompt = "a secret product launch teaser for ACME";
    const firstFrame = "https://bucket.s3.amazonaws.com/frames/face.png";
    const ex = createMcpVideoFailureExtractor();
    ex.observe(toolUse("video-echo-1", "generate_video", { prompt, first_frame: firstFrame }));
    const failure = ex.observe(
      toolResult(
        "video-echo-1",
        mcpText({
          failure_stage: "submit",
          error_category: "client_error",
          rejected_by: "provider",
          reason: `HTTP 422: input "${prompt}" frame ${firstFrame} too long`,
        }),
        true,
      ),
    );

    expect(failure?.reason).toContain("too long");
    expect(JSON.stringify(failure)).not.toContain("ACME");
    expect(JSON.stringify(failure)).not.toContain("face.png");
  });

  test("ignores ordinary tools and malformed failure metadata", () => {
    const ex = createMcpVideoFailureExtractor();
    ex.observe(toolUse("ordinary-1", "Read"));
    expect(ex.observe(toolResult("ordinary-1", "failed", true))).toBeNull();

    ex.observe(toolUse("video-2", "generate_video", { model: "bytedance/seedance-2.0-fast" }));
    expect(
      ex.observe(
        toolResult(
          "video-2",
          mcpText({
            failure_stage: "made_up_stage",
            error_category: "made_up_category",
            http_status: "secret",
          }),
          true,
        ),
      ),
    ).toBeNull();
  });
});

describe("video generation observability fields", () => {
  test("builds the exact redacted worker/Sentry event for a persisted tool failure", () => {
    const fields = videoGenerationFailureEventFields("task-1", "session-1", {
      toolName: "mcp__imagegen__generate_video",
      model: "bytedance/seedance-2.0-fast",
      failureStage: "download",
      errorCategory: "invalid_content",
      httpStatus: 200,
      providerJobIdPresent: true,
      submitCount: 1,
      pollCount: 2,
      billingRecorded: false,
    });

    expect(fields).toEqual({
      event: "video_generation_failure",
      task_id: "task-1",
      session_id: "session-1",
      tool_name: "mcp__imagegen__generate_video",
      model: "bytedance/seedance-2.0-fast",
      failure_stage: "download",
      error_category: "invalid_content",
      http_status: 200,
      provider_job_id_present: true,
      submit_attempt_count: 1,
      poll_count: 2,
      billing_recorded: false,
    });
    expect(JSON.stringify(fields)).not.toContain("data:image");
    expect(JSON.stringify(fields)).not.toContain("Bearer ");
  });

  test("carries the rejection source and sanitized reason into the worker/Sentry event", () => {
    const fields = videoGenerationFailureEventFields("task-1", "session-1", {
      toolName: "mcp__imagegen__generate_video",
      model: "bytedance/seedance-2.5",
      failureStage: "submit",
      errorCategory: "client_error",
      httpStatus: 400,
      rejectedBy: "studio_broker",
      reason: "invalid media request",
      providerJobIdPresent: false,
      submitCount: 1,
      pollCount: 0,
      billingRecorded: false,
    });

    expect(fields).toMatchObject({
      event: "video_generation_failure",
      http_status: 400,
      rejected_by: "studio_broker",
      reason: "invalid media request",
    });
  });

  test("builds the record_usage event without provider payloads", () => {
    expect(
      videoUsagePersistenceFailureEventFields("task-1", "session-1", {
        toolName: "mcp__imagegen__generate_video",
        model: "bytedance/seedance-2.0-fast",
        jobIdPresent: true,
        submitCount: 1,
        pollCount: 2,
      }),
    ).toEqual({
      event: "video_generation_failure",
      task_id: "task-1",
      session_id: "session-1",
      tool_name: "mcp__imagegen__generate_video",
      model: "bytedance/seedance-2.0-fast",
      failure_stage: "record_usage",
      error_category: "usage_persistence_failed",
      provider_job_id_present: true,
      submit_attempt_count: 1,
      poll_count: 2,
      billing_recorded: false,
    });
  });
});
