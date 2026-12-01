import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMcpUsageExtractor, createMcpVideoFailureExtractor } from "@/monitoring/mcp-usage-extractor.ts";
import { RUNTIME_TOKEN_AUDIENCE_OPENROUTER_IMAGE } from "@/runtime/runtime-wire.ts";
import { handleOpenRouterProxy } from "@/sandbox/proxy/handler.ts";
import { SlidingWindowRateLimiter } from "@/sandbox/proxy/rate-limit.ts";
import { issueSandboxToken, revokeSandboxToken } from "@/sandbox/proxy/tokens.ts";
import { buildGeneratedVideoPayload, buildVideoFailurePayload } from "../../mcp-imagegen.ts";
import {
  generateVideo,
  getVideoGenerationFailureMetadata,
  type VideoGenerationFailureMetadata,
  type VideoGenerationResult,
} from "../openrouter-video-client.ts";
import { saveVideoData } from "../video-storage.ts";

const VIDEO_FIXTURE = join(import.meta.dir, "../../../../test-fixtures/video-studio/tiny.mp4");
const SECRET_MARKERS = ["matrix-secret-token", "data:image/png;base64,"];
const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const TURN_ID = "22222222-2222-4222-8222-222222222222";

type Scenario =
  | "success"
  | "pre_connect"
  | "close_after_submit"
  | "submit_400"
  | "submit_401"
  | "submit_403"
  | "submit_429"
  | "submit_500"
  | "submit_502"
  | "submit_503"
  | "poll_temporary"
  | "poll_failed"
  | "poll_cancelled"
  | "poll_expired"
  | "download_empty"
  | "download_invalid"
  | "cost_missing"
  | "cost_valid";

interface MatrixRow {
  scenario: Scenario;
  providerPostCount: number;
  pollCount: number;
  jobIdPresent: boolean;
  artifactExists: boolean;
  videoUsageExists: boolean;
  model: string;
  costUsd: number | null;
  costSource: "provider" | "local_estimate" | null;
  toolError: Record<string, unknown> | null;
  workerEvent: ReturnType<ReturnType<typeof createMcpVideoFailureExtractor>["observe"]>;
}

const SCENARIOS: readonly Scenario[] = [
  "success",
  "pre_connect",
  "close_after_submit",
  "submit_400",
  "submit_401",
  "submit_403",
  "submit_429",
  "submit_500",
  "submit_502",
  "submit_503",
  "poll_temporary",
  "poll_failed",
  "poll_cancelled",
  "poll_expired",
  "download_empty",
  "download_invalid",
  "cost_missing",
  "cost_valid",
];

interface ExpectedMatrixRow {
  providerPostCount: number;
  pollCount: number;
  jobIdPresent: boolean;
  artifactExists: boolean;
  videoUsageExists: boolean;
  costUsd: number | null;
  costSource: "provider" | "local_estimate" | null;
  failureStage?: string;
  errorCategory?: string;
  httpStatus?: number;
}

const EXPECTED_MATRIX: Record<Scenario, ExpectedMatrixRow> = {
  success: {
    providerPostCount: 1,
    pollCount: 1,
    jobIdPresent: true,
    artifactExists: true,
    videoUsageExists: true,
    costUsd: 0.12,
    costSource: "provider",
  },
  pre_connect: {
    providerPostCount: 0,
    pollCount: 0,
    jobIdPresent: false,
    artifactExists: false,
    videoUsageExists: false,
    costUsd: null,
    costSource: null,
    failureStage: "connect",
    errorCategory: "transport",
    httpStatus: 502,
  },
  close_after_submit: {
    providerPostCount: 1,
    pollCount: 0,
    jobIdPresent: false,
    artifactExists: false,
    videoUsageExists: false,
    costUsd: null,
    costSource: null,
    failureStage: "submit",
    errorCategory: "unknown_outcome",
    httpStatus: 502,
  },
  submit_400: {
    providerPostCount: 1,
    pollCount: 0,
    jobIdPresent: false,
    artifactExists: false,
    videoUsageExists: false,
    costUsd: null,
    costSource: null,
    failureStage: "submit",
    errorCategory: "client_error",
    httpStatus: 400,
  },
  submit_401: {
    providerPostCount: 1,
    pollCount: 0,
    jobIdPresent: false,
    artifactExists: false,
    videoUsageExists: false,
    costUsd: null,
    costSource: null,
    failureStage: "submit",
    errorCategory: "client_error",
    httpStatus: 401,
  },
  submit_403: {
    providerPostCount: 1,
    pollCount: 0,
    jobIdPresent: false,
    artifactExists: false,
    videoUsageExists: false,
    costUsd: null,
    costSource: null,
    failureStage: "submit",
    errorCategory: "client_error",
    httpStatus: 403,
  },
  submit_429: {
    providerPostCount: 1,
    pollCount: 0,
    jobIdPresent: false,
    artifactExists: false,
    videoUsageExists: false,
    costUsd: null,
    costSource: null,
    failureStage: "submit",
    errorCategory: "rate_limit",
    httpStatus: 429,
  },
  submit_500: {
    providerPostCount: 1,
    pollCount: 0,
    jobIdPresent: false,
    artifactExists: false,
    videoUsageExists: false,
    costUsd: null,
    costSource: null,
    failureStage: "submit",
    errorCategory: "unknown_outcome",
    httpStatus: 500,
  },
  submit_502: {
    providerPostCount: 1,
    pollCount: 0,
    jobIdPresent: false,
    artifactExists: false,
    videoUsageExists: false,
    costUsd: null,
    costSource: null,
    failureStage: "submit",
    errorCategory: "unknown_outcome",
    httpStatus: 502,
  },
  submit_503: {
    providerPostCount: 1,
    pollCount: 0,
    jobIdPresent: false,
    artifactExists: false,
    videoUsageExists: false,
    costUsd: null,
    costSource: null,
    failureStage: "submit",
    errorCategory: "unknown_outcome",
    httpStatus: 503,
  },
  poll_temporary: {
    providerPostCount: 1,
    pollCount: 2,
    jobIdPresent: true,
    artifactExists: true,
    videoUsageExists: true,
    costUsd: 0.2,
    costSource: "provider",
  },
  poll_failed: {
    providerPostCount: 1,
    pollCount: 1,
    jobIdPresent: true,
    artifactExists: false,
    videoUsageExists: false,
    costUsd: null,
    costSource: null,
    failureStage: "poll",
    errorCategory: "terminal_status",
  },
  poll_cancelled: {
    providerPostCount: 1,
    pollCount: 1,
    jobIdPresent: true,
    artifactExists: false,
    videoUsageExists: false,
    costUsd: null,
    costSource: null,
    failureStage: "poll",
    errorCategory: "terminal_status",
  },
  poll_expired: {
    providerPostCount: 1,
    pollCount: 1,
    jobIdPresent: true,
    artifactExists: false,
    videoUsageExists: false,
    costUsd: null,
    costSource: null,
    failureStage: "poll",
    errorCategory: "terminal_status",
  },
  download_empty: {
    providerPostCount: 1,
    pollCount: 1,
    jobIdPresent: true,
    artifactExists: false,
    videoUsageExists: false,
    costUsd: null,
    costSource: null,
    failureStage: "download",
    errorCategory: "invalid_content",
    httpStatus: 200,
  },
  download_invalid: {
    providerPostCount: 1,
    pollCount: 1,
    jobIdPresent: true,
    artifactExists: false,
    videoUsageExists: false,
    costUsd: null,
    costSource: null,
    failureStage: "download",
    errorCategory: "invalid_content",
    httpStatus: 200,
  },
  cost_missing: {
    providerPostCount: 1,
    pollCount: 1,
    jobIdPresent: true,
    artifactExists: true,
    videoUsageExists: true,
    costUsd: 0.75,
    costSource: "local_estimate",
  },
  cost_valid: {
    providerPostCount: 1,
    pollCount: 1,
    jobIdPresent: true,
    artifactExists: true,
    videoUsageExists: true,
    costUsd: 0.42,
    costSource: "provider",
  },
};

function statusFromScenario(scenario: Scenario): number | null {
  const match = /^submit_(\d+)$/.exec(scenario);
  return match?.[1] ? Number(match[1]) : null;
}

function terminalStatus(scenario: Scenario): "failed" | "cancelled" | "expired" | null {
  if (scenario === "poll_failed") return "failed";
  if (scenario === "poll_cancelled") return "cancelled";
  if (scenario === "poll_expired") return "expired";
  return null;
}

function toolUse(toolUseId: string) {
  return {
    content: {
      type: "tool_use",
      toolUseId,
      toolName: "mcp__imagegen__generate_video",
      input: {
        model: "bytedance/seedance-2.0-fast",
        prompt: "matrix-secret-token",
        first_frame: "data:image/png;base64,matrix-secret-token",
      },
    },
  } as const;
}

function toolResult(toolUseId: string, output: Record<string, unknown>, isError: boolean) {
  return {
    content: {
      type: "tool_result",
      toolUseId,
      output: [{ type: "text", text: JSON.stringify(output) }],
      isError,
    },
  } as const;
}

test("real broker and fake HTTP provider cover the complete one-submit video matrix", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "openrouter-video-server-matrix-"));
  const fixtureBytes = await Bun.file(VIDEO_FIXTURE).arrayBuffer();
  let activeScenario: Scenario = "success";
  let providerPostCount = 0;
  let providerPollCount = 0;

  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "POST" && url.pathname === "/api/v1/videos") {
        providerPostCount++;
        const status = statusFromScenario(activeScenario);
        if (status !== null) return new Response("fake provider submit failure", { status });
        return Response.json(
          {
            id: `job-${activeScenario}`,
            polling_url: `/api/v1/videos/job-${activeScenario}`,
            status: "pending",
            generation_id: `gen-${activeScenario}`,
          },
          { status: 202 },
        );
      }

      if (
        req.method === "GET" &&
        url.pathname.startsWith("/api/v1/videos/job-") &&
        !url.pathname.endsWith("/content")
      ) {
        providerPollCount++;
        if (activeScenario === "poll_temporary" && providerPollCount === 1) {
          return new Response("temporary fake provider poll failure", { status: 503 });
        }
        const terminal = terminalStatus(activeScenario);
        return Response.json({
          id: `job-${activeScenario}`,
          polling_url: `/api/v1/videos/job-${activeScenario}`,
          status: terminal ?? "completed",
          generation_id: `gen-${activeScenario}`,
          ...(terminal ? { error: `fake ${terminal}` } : {}),
          ...(activeScenario === "success" ? { usage: { cost: 0.12, is_byok: false } } : {}),
          ...(activeScenario === "cost_valid" ? { usage: { cost: 0.42, is_byok: false } } : {}),
        });
      }

      if (req.method === "GET" && url.pathname.endsWith("/content")) {
        if (activeScenario === "download_empty") {
          return new Response(new Uint8Array(), { headers: { "Content-Type": "video/mp4" } });
        }
        if (activeScenario === "download_invalid") {
          return new Response("not an mp4", { headers: { "Content-Type": "video/mp4" } });
        }
        return new Response(fixtureBytes, { headers: { "Content-Type": "video/mp4" } });
      }

      if (req.method === "GET" && url.pathname === "/api/v1/generation") {
        if (activeScenario === "cost_missing") return new Response("missing", { status: 404 });
        return Response.json({ data: { total_cost: 0.2, is_byok: false } });
      }

      return new Response("unexpected fake-provider request", { status: 404 });
    },
  });

  const proxyToken = issueSandboxToken(
    "video-server-matrix",
    SESSION_ID,
    RUNTIME_TOKEN_AUDIENCE_OPENROUTER_IMAGE,
    TURN_ID,
  );
  const providerOrigin = `http://127.0.0.1:${provider.port}`;
  const broker = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      return handleOpenRouterProxy(req, {
        getApiKey: () => "fake-provider-key",
        rateLimiter: new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 1_000 }),
        admitSandboxLlmRequest: async ({ sessionId, turnId }) => {
          expect(sessionId).toBe(SESSION_ID);
          expect(turnId).toBe(TURN_ID);
          return true;
        },
        resolveOpenRouterMediaPolicy: async ({ sessionId, turnId }) => {
          expect(sessionId).toBe(SESSION_ID);
          expect(turnId).toBe(TURN_ID);
          return { kind: "standard", videoAllowed: true };
        },
        upstreamFetch: async (upstreamReq) => {
          if (activeScenario === "pre_connect" && upstreamReq.method === "POST") {
            throw Object.assign(new Error("pre-connect fixture"), { code: "ConnectionRefused" });
          }
          const upstreamUrl = new URL(upstreamReq.url);
          const response = await fetch(`${providerOrigin}${upstreamUrl.pathname}${upstreamUrl.search}`, {
            method: upstreamReq.method,
            headers: upstreamReq.headers,
            body: ["GET", "HEAD"].includes(upstreamReq.method) ? undefined : await upstreamReq.arrayBuffer(),
            redirect: "manual",
          });
          if (activeScenario === "close_after_submit" && upstreamReq.method === "POST") {
            throw Object.assign(new Error("connection closed after submit fixture"), { code: "ConnectionReset" });
          }
          return response;
        },
      });
    },
  });

  const rows: MatrixRow[] = [];
  try {
    for (const scenario of SCENARIOS) {
      activeScenario = scenario;
      providerPostCount = 0;
      providerPollCount = 0;
      const toolUseId = `tool-${scenario}`;
      let result: VideoGenerationResult | null = null;
      let failure: VideoGenerationFailureMetadata | undefined;

      try {
        result = await generateVideo(
          {
            prompt: "matrix-secret-token",
            seconds: 4,
            size: "auto",
            firstFrameUrl: "data:image/png;base64,matrix-secret-token",
          },
          {
            apiKey: proxyToken,
            model: "bytedance/seedance-2.0-fast",
            timeoutMs: 5_000,
            baseUrl: `http://127.0.0.1:${broker.port}/proxy/openrouter/api/v1`,
            pollIntervalMs: 1,
            retryInitialDelayMs: 1,
          },
        );
      } catch (error) {
        failure = getVideoGenerationFailureMetadata(error);
      }

      const usageExtractor = createMcpUsageExtractor({ videoFallbackUsd: 0.75 });
      const failureExtractor = createMcpVideoFailureExtractor();
      usageExtractor.observe(toolUse(toolUseId));
      failureExtractor.observe(toolUse(toolUseId));

      let artifactExists = false;
      let toolPayload: Record<string, unknown>;
      if (result) {
        const stored = await saveVideoData(result.video_data, result.source_url, {
          storageDir: join(scratch, scenario),
          baseUrl: `videos/${scenario}`,
        });
        artifactExists = await Bun.file(stored.path).exists();
        toolPayload = buildGeneratedVideoPayload(stored, result, result.cost_usd);
      } else {
        expect(failure, scenario).toBeDefined();
        if (!failure) throw new Error(`missing failure metadata for ${scenario}`);
        toolPayload = buildVideoFailurePayload(failure);
      }

      const resultEnvelope = toolResult(toolUseId, toolPayload, result === null);
      const usage = usageExtractor.observe(resultEnvelope);
      const observedFailure = failureExtractor.observe(resultEnvelope);
      const row: MatrixRow = {
        scenario,
        providerPostCount,
        pollCount: providerPollCount,
        jobIdPresent: result !== null || failure?.jobIdPresent === true,
        artifactExists,
        videoUsageExists: usage.some((entry) => entry.type === "video_gen"),
        model: result?.model ?? "bytedance/seedance-2.0-fast",
        costUsd: usage[0]?.costUsd ?? null,
        costSource: usage[0]?.costSource ?? null,
        toolError: result ? null : toolPayload,
        workerEvent: observedFailure,
      };
      rows.push(row);

      expect(result?.submit_count ?? failure?.submitCount, scenario).toBe(1);
      expect(providerPostCount, scenario).toBe(scenario === "pre_connect" ? 0 : 1);
      expect(artifactExists, scenario).toBe(result !== null);
      expect(row.videoUsageExists, scenario).toBe(result !== null);
      expect(observedFailure !== null, scenario).toBe(result === null);
      for (const marker of SECRET_MARKERS) {
        expect(JSON.stringify({ toolError: row.toolError, workerEvent: row.workerEvent }), scenario).not.toContain(
          marker,
        );
      }
      expect(
        {
          providerPostCount: row.providerPostCount,
          pollCount: row.pollCount,
          jobIdPresent: row.jobIdPresent,
          artifactExists: row.artifactExists,
          videoUsageExists: row.videoUsageExists,
          costUsd: row.costUsd,
          costSource: row.costSource,
          ...(row.toolError?.failure_stage ? { failureStage: row.toolError.failure_stage } : {}),
          ...(row.toolError?.error_category ? { errorCategory: row.toolError.error_category } : {}),
          ...(row.toolError?.http_status ? { httpStatus: row.toolError.http_status } : {}),
        },
        scenario,
      ).toEqual(EXPECTED_MATRIX[scenario]);
    }

    expect(rows.find((row) => row.scenario === "close_after_submit")).toMatchObject({
      providerPostCount: 1,
      pollCount: 0,
      jobIdPresent: false,
      artifactExists: false,
      videoUsageExists: false,
      toolError: {
        failure_stage: "submit",
        error_category: "unknown_outcome",
        submit_count: 1,
      },
    });
    expect(rows.find((row) => row.scenario === "poll_temporary")).toMatchObject({
      providerPostCount: 1,
      pollCount: 2,
      jobIdPresent: true,
      artifactExists: true,
      videoUsageExists: true,
    });
    for (const terminal of ["poll_failed", "poll_cancelled", "poll_expired"] as const) {
      expect(rows.find((row) => row.scenario === terminal)).toMatchObject({
        providerPostCount: 1,
        pollCount: 1,
        jobIdPresent: true,
        artifactExists: false,
        videoUsageExists: false,
        toolError: {
          failure_stage: "poll",
          error_category: "terminal_status",
          rejected_by: "provider",
          reason: `fake ${terminalStatus(terminal)}`,
        },
        // The worker's "video generation failed" log carries the same reason.
        workerEvent: { failureStage: "poll", rejectedBy: "provider", reason: `fake ${terminalStatus(terminal)}` },
      });
    }
    expect(rows.find((row) => row.scenario === "download_empty")).toMatchObject({
      artifactExists: false,
      videoUsageExists: false,
      toolError: { failure_stage: "download", error_category: "invalid_content" },
    });
    expect(rows.find((row) => row.scenario === "download_invalid")).toMatchObject({
      artifactExists: false,
      videoUsageExists: false,
      toolError: { failure_stage: "download", error_category: "invalid_content" },
    });
    expect(rows.find((row) => row.scenario === "cost_missing")).toMatchObject({
      artifactExists: true,
      videoUsageExists: true,
      costUsd: 0.75,
      costSource: "local_estimate",
    });
    expect(rows.find((row) => row.scenario === "cost_valid")).toMatchObject({
      artifactExists: true,
      videoUsageExists: true,
      costUsd: 0.42,
      costSource: "provider",
    });
    for (const rejected of ["submit_400", "submit_401", "submit_403"] as const) {
      expect(rows.find((row) => row.scenario === rejected)?.toolError, rejected).toMatchObject({
        rejected_by: "provider",
        reason: "fake provider submit failure",
      });
    }
    for (const row of rows.filter(
      (candidate) => !candidate.scenario.match(/^(submit_40[013]|poll_(failed|cancelled|expired))$/),
    )) {
      expect(row.toolError ?? {}, row.scenario).not.toHaveProperty("reason");
    }

    // The broker's own refusal never reaches the provider and is labelled as Studio's.
    let brokerFailure: VideoGenerationFailureMetadata | undefined;
    const postsBefore = providerPostCount;
    try {
      await generateVideo(
        { prompt: "matrix-secret-token", seconds: 4, size: "auto" },
        {
          apiKey: proxyToken,
          model: "vendor/not-in-the-video-catalog",
          timeoutMs: 5_000,
          baseUrl: `http://127.0.0.1:${broker.port}/proxy/openrouter/api/v1`,
          pollIntervalMs: 1,
          retryInitialDelayMs: 1,
        },
      );
    } catch (error) {
      brokerFailure = getVideoGenerationFailureMetadata(error);
    }
    expect(providerPostCount).toBe(postsBefore);
    expect(brokerFailure ? buildVideoFailurePayload(brokerFailure) : null).toMatchObject({
      failure_stage: "submit",
      error_category: "client_error",
      http_status: 403,
      rejected_by: "studio_broker",
      reason:
        "IMAGE_POLICY_DENIED: vendor/not-in-the-video-catalog is not a video model Studio offers. Use a model id listed in the tool description.",
    });
  } finally {
    broker.stop(true);
    provider.stop(true);
    revokeSandboxToken(proxyToken);
    await rm(scratch, { recursive: true, force: true });
  }
}, 45_000);
