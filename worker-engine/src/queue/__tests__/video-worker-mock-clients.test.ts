import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probeDurationSeconds } from "../video-export.ts";
import { createMockFfmpegRunner, createMockReviewClient, shouldUseMockProvider } from "../video-worker-mock-clients.ts";

describe("shouldUseMockProvider", () => {
  const original = process.env.MOCK_VIDEO_PROVIDER;

  afterEach(() => {
    if (original === undefined) delete process.env.MOCK_VIDEO_PROVIDER;
    else process.env.MOCK_VIDEO_PROVIDER = original;
  });

  test("keeps real provider clients as the default outside explicit local QA", () => {
    delete process.env.MOCK_VIDEO_PROVIDER;
    expect(shouldUseMockProvider()).toBe(false);
    process.env.MOCK_VIDEO_PROVIDER = "0";
    expect(shouldUseMockProvider()).toBe(false);
  });

  test("uses deterministic clients only when local QA explicitly opts in", () => {
    process.env.MOCK_VIDEO_PROVIDER = "1";
    expect(shouldUseMockProvider()).toBe(true);
  });
});

describe("createMockFfmpegRunner", () => {
  const workDirs: string[] = [];

  afterEach(() => {
    for (const workDir of workDirs.splice(0)) {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("returns a five-second clip for normalization and a ten-second clip for concatenation", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "video-mock-"));
    workDirs.push(workDir);
    const normalizedPath = join(workDir, "normalized.mp4");
    const finalPath = join(workDir, "final.mp4");
    const runFfmpeg = createMockFfmpegRunner();

    expect((await runFfmpeg(["-i", "raw.mp4", normalizedPath])).exitCode).toBe(0);
    expect((await runFfmpeg(["-f", "concat", "-i", "concat.txt", finalPath])).exitCode).toBe(0);

    const normalized = readFileSync(normalizedPath);
    const assembled = readFileSync(finalPath);
    expect(normalized.byteLength).toBeGreaterThan(0);
    expect(assembled.byteLength).toBeGreaterThan(normalized.byteLength);
  });

  test("reports the fixture duration for generation metadata", async () => {
    const duration = await probeDurationSeconds("fixture.mp4", createMockFfmpegRunner());

    expect(duration).toBe(5);
  });

  test("materializes non-empty JPEG evidence for visual review sampling", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "video-mock-review-"));
    workDirs.push(workDir);
    const framePath = join(workDir, "review-frame-0.jpg");

    const result = await createMockFfmpegRunner()(["-frames:v", "1", framePath]);

    expect(result.exitCode).toBe(0);
    expect(readFileSync(framePath)).toEqual(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  });
});

describe("createMockReviewClient", () => {
  test("never presents mock metadata and placeholder frames as a visual PASS", async () => {
    const report = await createMockReviewClient().scoreVideoQuality(
      {
        platform: "tiktok",
        aspectRatio: "9:16",
        durationSeconds: 10,
        targetDurationSeconds: 10,
        clipCount: 1,
        brandNotes: null,
        objective: "Show bouncing text",
        requiredContent: "STUDIO ROCKS bouncing over water",
      },
      {
        frames: [0, 2.5, 5, 7.5, 9.96].map((atSeconds) => ({
          mediaType: "image/jpeg",
          dataBase64: "AQID",
          atSeconds,
        })),
      },
    );

    expect(report.review_mode).toBe("unverified");
    expect(report.overall_verdict).toBe("FAILED");
    expect(report.required_content.status).toBe("UNVERIFIED");
    expect(report.confidence).toBe(0);
  });
});
