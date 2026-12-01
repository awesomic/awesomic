/**
 * Deterministic in-process mock OpenRouter image + video clients for the
 * video-generation worker. Gated on `MOCK_VIDEO_PROVIDER=1` from boot
 * (main.ts) and from Playwright's `webServer.env` (playwright.config.ts) —
 * the real path stays untouched in production.
 *
 * Contract mirrors `VideoWorkerImageClient` / `VideoWorkerVideoClient`:
 *  - `generateImage` / `editImage` return a base64-encoded tiny PNG.
 *  - `submitVideoJob` returns a fake provider id immediately.
 *  - `pollVideoJob` waits `MOCK_VIDEO_LATENCY_MS` then returns `completed`
 *    (configurable via env so reload-mid-generation tests can race it).
 *  - `downloadVideoContent` returns the bytes of a known-good tiny MP4.
 *  - `MOCK_VIDEO_FAIL_NEXT=1` forces the next image AND video call to fail
 *    once, then auto-clears — used by failure-and-retry.spec.ts.
 */

import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FfmpegResult, FfmpegRunner } from "./video-export.ts";
import type {
  VideoWorkerImageClient,
  VideoWorkerReviewClient,
  VideoWorkerVideoClient,
} from "./video-generation-worker.ts";

const FIXTURE_DIR = join(process.cwd(), "test-fixtures", "video-studio");
const GENERATED_CLIP_FIXTURE = "tiny.mp4";
const ASSEMBLED_VIDEO_FIXTURE = "tiny-10s.mp4";
const GENERATED_CLIP_DURATION_STDERR = "Duration: 00:00:05.00, start: 0.000000, bitrate: 14 kb/s";

let cachedPngBase64: string | null = null;
let cachedMp4Bytes: ArrayBuffer | null = null;

function loadPngBase64(): string {
  if (cachedPngBase64) return cachedPngBase64;
  const bytes = readFileSync(join(FIXTURE_DIR, "tiny.png"));
  cachedPngBase64 = `data:image/png;base64,${bytes.toString("base64")}`;
  return cachedPngBase64;
}

function loadMp4Bytes(): ArrayBuffer {
  if (cachedMp4Bytes) return cachedMp4Bytes;
  const buf = readFileSync(join(FIXTURE_DIR, GENERATED_CLIP_FIXTURE));
  const out = new ArrayBuffer(buf.byteLength);
  new Uint8Array(out).set(buf);
  cachedMp4Bytes = out;
  return out;
}

const FAIL_SENTINEL = "__E2E_FAIL_ONCE__";
const FAIL_ALWAYS_SENTINEL = "__E2E_FAIL_ALWAYS__";

const failedOncePromptHashes = new Set<string>();

function shouldFailForPrompt(prompt: string | undefined): boolean {
  if (!prompt) return false;
  if (prompt.includes(FAIL_ALWAYS_SENTINEL)) return true;
  if (prompt.includes(FAIL_SENTINEL)) {
    if (failedOncePromptHashes.has(prompt)) return false;
    failedOncePromptHashes.add(prompt);
    return true;
  }
  return false;
}

function latencyMs(): number {
  const raw = process.env.MOCK_VIDEO_LATENCY_MS;
  if (!raw) return 50;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 50;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createMockImageClient(): VideoWorkerImageClient {
  const result = () => ({
    image_data: loadPngBase64(),
    model: "mock/image-preview",
    cost_usd: 0.001,
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  });
  return {
    generateImage: async (params) => {
      await sleep(latencyMs());
      if (shouldFailForPrompt(params.prompt)) throw new Error("mock image provider rejected the prompt (test)");
      return result();
    },
    editImage: async (params) => {
      await sleep(latencyMs());
      if (shouldFailForPrompt(params.instruction)) throw new Error("mock image provider rejected the edit (test)");
      return result();
    },
  };
}

export function createMockVideoClient(): VideoWorkerVideoClient {
  let lastPrompt: string | undefined;
  return {
    submitVideoJob: async (params) => {
      lastPrompt = params.prompt;
      if (shouldFailForPrompt(params.prompt)) throw new Error("mock video provider submit failed (test)");
      const id = `mock-video-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      return { id, polling_url: `videos/${id}`, status: "in_progress" };
    },
    pollVideoJob: async (submitResult) => {
      await sleep(latencyMs());
      if (lastPrompt?.includes(FAIL_ALWAYS_SENTINEL)) {
        return {
          ...submitResult,
          status: "failed",
          error: "mock video provider terminal failure (test)",
        };
      }
      return {
        ...submitResult,
        status: "completed",
        unsigned_urls: [`mock://${submitResult.id}/content`],
        usage: { cost: 0.05 },
      };
    },
    downloadVideoContent: async () => {
      const bytes = loadMp4Bytes();
      return bytes.slice(0);
    },
  };
}

export function createMockReviewClient(): VideoWorkerReviewClient {
  return {
    scoreVideoQuality: async (input, opts) => ({
      hook: { status: "UNVERIFIED", rationale: "Mock QA does not inspect rendered pixels." },
      message_clarity: { status: "UNVERIFIED", rationale: "Mock QA does not inspect rendered pixels." },
      visual_consistency: { status: "UNVERIFIED", rationale: "Mock QA does not inspect rendered pixels." },
      cta: { status: "UNVERIFIED", rationale: "Mock QA does not inspect rendered pixels." },
      platform_compliance: {
        status: "UNVERIFIED",
        rationale: `Mock QA recorded ${input.platform} ${input.aspectRatio} but did not inspect the render.`,
      },
      safe_zones: { status: "UNVERIFIED", rationale: "Mock QA does not inspect rendered pixels." },
      required_content: { status: "UNVERIFIED", rationale: "Mock QA cannot verify subjects or exact text." },
      requested_motion: { status: "UNVERIFIED", rationale: "Mock QA cannot verify motion." },
      continuity: { status: "UNVERIFIED", rationale: "Mock QA cannot verify continuity." },
      confidence: 0,
      overall_verdict: "FAILED",
      summary: "Mock provider output is unverified and cannot grant creative approval.",
      review_mode: "unverified",
      evidence_frames: (opts?.frames ?? []).map((frame) => ({ at_seconds: frame.atSeconds })),
    }),
  };
}

export const MOCK_FAIL_ONCE_SENTINEL = FAIL_SENTINEL;
export const MOCK_FAIL_ALWAYS_SENTINEL = FAIL_ALWAYS_SENTINEL;

/**
 * In-process FFmpeg stand-in for e2e — copies the fixture mp4 to the
 * caller-supplied output path. Mirrors the real runner's contract: the
 * output file must exist and contain non-empty bytes after the call.
 * The last positional argv entry is the output path for both
 * `buildNormalizeArgs` and `buildConcatArgs`.
 */
export function createMockFfmpegRunner(): FfmpegRunner {
  return async (args: string[]): Promise<FfmpegResult> => {
    if (args.length === 2 && args[0] === "-i") {
      return { exitCode: 1, stderr: GENERATED_CLIP_DURATION_STDERR };
    }
    const outputPath = args[args.length - 1];
    if (outputPath?.endsWith(".mp4")) {
      try {
        const fixtureName = args.includes("concat") ? ASSEMBLED_VIDEO_FIXTURE : GENERATED_CLIP_FIXTURE;
        copyFileSync(join(FIXTURE_DIR, fixtureName), outputPath);
      } catch {
        return { exitCode: 1, stderr: "mock ffmpeg: fixture copy failed" };
      }
    } else if (outputPath?.endsWith(".jpg")) {
      // Frame sampling only requires non-empty JPEG evidence; the mock review
      // client is deterministic and does not decode the pixels.
      writeFileSync(outputPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    }
    return { exitCode: 0, stderr: "" };
  };
}

export function shouldUseMockProvider(): boolean {
  return process.env.MOCK_VIDEO_PROVIDER === "1";
}
