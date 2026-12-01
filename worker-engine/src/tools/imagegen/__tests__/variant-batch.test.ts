/**
 * Tests for the N-variant batch runner. Uses an injected generate fn so we
 * never hit the network and can deterministically force partial failures.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { CostTracker } from "../cost-tracker.ts";
import type { ImageStorageConfig } from "../image-storage.ts";
import type { ImageGenerateParams, ImageGenerationResult, OpenRouterConfig } from "../openrouter-client.ts";
import { ImageModelRefusalError } from "../openrouter-client.ts";
import { runSingleGeneration, runVariantBatch } from "../variant-batch.ts";

const TEST_DIR = join(import.meta.dir, "..", "..", "..", "..", "artifacts", "test-variant-batch");

const storageConfig: ImageStorageConfig = {
  storageDir: TEST_DIR,
  baseUrl: "src/assets/img",
};

const config: OpenRouterConfig = {
  apiKey: "test-key",
  model: "google/gemini-3.1-flash-image",
  timeoutMs: 5_000,
  baseUrl: "https://openrouter.test/api/v1",
};

const baseParams: ImageGenerateParams = { prompt: "test", aspect_ratio: "1:1" };

function fakeResult(overrides: Partial<ImageGenerationResult> = {}): ImageGenerationResult {
  return {
    image_data: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==",
    model: "google/gemini-3.1-flash-image",
    cost_usd: 0.03,
    usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
    ...overrides,
  };
}

describe("variant-batch", () => {
  beforeEach(() => mkdirSync(TEST_DIR, { recursive: true }));
  afterEach(() => {
    try {
      rmSync(TEST_DIR, { recursive: true, force: true });
    } catch {}
  });

  test("n=4 returns 4 variants when all succeed (parallel)", async () => {
    let calls = 0;
    const tracker = new CostTracker();
    const gen = async () => {
      calls += 1;
      return fakeResult();
    };

    const result = await runVariantBatch(baseParams, config, storageConfig, tracker, 4, { generate: gen });

    expect(calls).toBe(4);
    expect(result.variants).toHaveLength(4);
    expect(result.refusals).toHaveLength(0);
    expect(result.errors).toHaveLength(0);
    expect(result.variants.every((variant) => variant.url.startsWith("src/assets/img/img-"))).toBe(true);
    // Each variant got a unique id (parallel calls produced distinct saves)
    const ids = new Set(result.variants.map((v) => v.image_id));
    expect(ids.size).toBe(4);
    // Cost accumulates across variants
    const total = result.variants.reduce((s, v) => s + v.cost_usd, 0);
    expect(total).toBeCloseTo(0.12, 5);
  });

  test("a size the model adjusted reaches every variant so the agent sees the size used", async () => {
    const tracker = new CostTracker();
    const sizeAdjusted = { requested: "1920x1080", used: "1920x1088", reason: "width and height divisible by 16" };
    const adjusted = await runVariantBatch(baseParams, config, storageConfig, tracker, 2, {
      generate: async () => fakeResult({ size_adjusted: sizeAdjusted }),
    });
    expect(adjusted.variants.map((variant) => variant.size_adjusted)).toEqual([sizeAdjusted, sizeAdjusted]);

    const untouched = await runSingleGeneration(baseParams, config, storageConfig, tracker, {
      generate: async () => fakeResult(),
    });
    expect("size_adjusted" in untouched).toBe(false);
  });

  test("partial failure: 3 succeed + 1 throws → returns 3 variants + 1 error", async () => {
    let calls = 0;
    const tracker = new CostTracker();
    const gen = async () => {
      calls += 1;
      if (calls === 3) throw new Error("simulated provider 503");
      return fakeResult();
    };

    const result = await runVariantBatch(baseParams, config, storageConfig, tracker, 4, { generate: gen });

    expect(result.variants).toHaveLength(3);
    expect(result.errors).toEqual(["simulated provider 503"]);
    expect(result.refusals).toHaveLength(0);
  });

  test("refusal in batch: collected separately from generic errors", async () => {
    let calls = 0;
    const tracker = new CostTracker();
    const gen = async () => {
      calls += 1;
      if (calls === 1) throw new ImageModelRefusalError("I cannot generate that.");
      if (calls === 2) throw new Error("network glitch");
      return fakeResult();
    };

    const result = await runVariantBatch(baseParams, config, storageConfig, tracker, 4, { generate: gen });

    expect(result.variants).toHaveLength(2);
    expect(result.refusals).toHaveLength(1);
    expect(result.refusals[0]).toBeInstanceOf(ImageModelRefusalError);
    expect(result.errors).toEqual(["network glitch"]);
  });

  test("all fail: caller can detect via empty variants array", async () => {
    const tracker = new CostTracker();
    const gen = async () => {
      throw new Error("upstream down");
    };

    const result = await runVariantBatch(baseParams, config, storageConfig, tracker, 4, { generate: gen });

    expect(result.variants).toHaveLength(0);
    expect(result.errors).toHaveLength(4);
  });

  test("all refusals: refusals array gets populated, variants empty", async () => {
    const tracker = new CostTracker();
    const gen = async () => {
      throw new ImageModelRefusalError("Sorry, can't generate that prompt.");
    };

    const result = await runVariantBatch(baseParams, config, storageConfig, tracker, 4, { generate: gen });

    expect(result.variants).toHaveLength(0);
    expect(result.refusals).toHaveLength(4);
    expect(result.errors).toHaveLength(0);
  });

  test("n=2: respects the requested count", async () => {
    let calls = 0;
    const tracker = new CostTracker();
    const gen = async () => {
      calls += 1;
      return fakeResult();
    };

    const result = await runVariantBatch(baseParams, config, storageConfig, tracker, 2, { generate: gen });

    expect(calls).toBe(2);
    expect(result.variants).toHaveLength(2);
  });

  test("single generation returns provider model and zero cost when usage cost is absent", async () => {
    const tracker = new CostTracker();
    const seenParams: ImageGenerateParams[] = [];
    const gen = async (params: ImageGenerateParams) => {
      seenParams.push(params);
      return fakeResult({ model: "openai/gpt-5-image", cost_usd: undefined });
    };

    const result = await runSingleGeneration(
      { ...baseParams, reference_images: ["https://example.test/ref.png"], size: "1080x1080" },
      config,
      storageConfig,
      tracker,
      { generate: gen },
    );

    expect(seenParams).toEqual([
      { prompt: "test", aspect_ratio: "1:1", reference_images: ["https://example.test/ref.png"], size: "1080x1080" },
    ]);
    expect(result.model).toBe("openai/gpt-5-image");
    expect(result.cost_usd).toBe(0);
    expect(tracker.getStats().total_cost_usd).toBe(0);
  });

  // Proven by ordering, not by a stopwatch: every call must start before any of
  // them is allowed to finish, which only holds if the batch fans out. The wall
  // clock version (4 x 30ms under a 90ms ceiling) measured the runner instead of
  // the code and failed on CI whenever the host was busy.
  test("calls run in parallel (not sequential)", async () => {
    const tracker = new CostTracker();
    const VARIANTS = 4;
    let started = 0;
    let releaseAll!: () => void;
    const allStarted = new Promise<void>((resolve) => {
      releaseAll = resolve;
    });
    const gen = async () => {
      started += 1;
      // Sequential execution never reaches VARIANTS here, so the batch would
      // deadlock on `allStarted` and fail the test by timeout.
      if (started === VARIANTS) releaseAll();
      await allStarted;
      return fakeResult();
    };

    const result = await runVariantBatch(baseParams, config, storageConfig, tracker, VARIANTS, { generate: gen });

    expect(started).toBe(VARIANTS);
    expect(result.variants).toHaveLength(VARIANTS);
  });

  test("descriptive basename deduplicates parallel variants", async () => {
    const tracker = new CostTracker();
    const gen = async () => fakeResult();

    const result = await runVariantBatch(baseParams, config, storageConfig, tracker, 4, {
      basename: "Homepage Hero",
      generate: gen,
    });

    expect(new Set(result.variants.map((variant) => variant.image_id))).toEqual(
      new Set(["homepage-hero", "homepage-hero-2", "homepage-hero-3", "homepage-hero-4"]),
    );
  });
});
