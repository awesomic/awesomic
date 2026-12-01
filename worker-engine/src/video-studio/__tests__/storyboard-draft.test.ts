import { describe, expect, test } from "bun:test";
import {
  getVideoModelCapabilities,
  VIDEO_MODEL_CAPABILITY_IDS,
} from "../../tools/imagegen/video-model-capabilities.ts";
import { VIDEO_DURATION_BOUNDS_SECONDS } from "../../tools/imagegen/video-model-limits.ts";
import {
  buildStoryboardDraftPrompt,
  distributeShotSeconds,
  draftStoryboardWithOpenRouter,
  normalizeStoryboardDraftResult,
  parseStoryboardDraftResponse,
  storyboardDraftModelFromEnv,
} from "../storyboard-draft.ts";

describe("storyboard draft helpers", () => {
  test("builds a prompt with the requested total duration and shot count", () => {
    const prompt = buildStoryboardDraftPrompt({
      title: "CEO Demo",
      objective: "Show a modern home build from empty lot to final reveal.",
      platform: "tiktok",
      durationSeconds: 15,
      shotCount: 5,
      defaultModel: "bytedance/seedance-2.0-fast",
      frameMode: "keyframes_and_reference",
      brandNotes: "Premium, realistic, no text overlays.",
    });

    expect(prompt).toContain("total duration: 15s");
    expect(prompt).toContain("shot count: 5");
    expect(prompt).toContain("first keyframes, last keyframes, and reference prompts");
    expect(prompt).toContain("all shots combined must stay within 15s");
    expect(prompt).toContain("Return only JSON");
  });

  test("derives the model note from the capability catalog, not the model brand", () => {
    const promptFor = (defaultModel: string | undefined) =>
      buildStoryboardDraftPrompt({
        title: "CEO Demo",
        objective: "Show a modern home build.",
        platform: "tiktok",
        durationSeconds: 15,
        shotCount: 5,
        defaultModel,
        frameMode: "keyframes_and_reference",
      });

    // The note promised reference prompts to any model whose id spelled
    // "seedance". Pin it to the catalog so a renamed model, or a new one that
    // gains references, cannot drift the instruction the agent reads.
    for (const model of VIDEO_MODEL_CAPABILITY_IDS) {
      expect({ model, promisesReferences: promptFor(model).includes("reference prompts") }).toEqual({
        model,
        promisesReferences: getVideoModelCapabilities(model).inputReferences,
      });
    }
    expect(promptFor(undefined)).not.toContain("reference prompts");
  });

  test("parses fenced JSON into storyboard shots", () => {
    const parsed = parseStoryboardDraftResponse(
      "```json\n" +
        JSON.stringify({
          shots: [
            {
              title: "Hook",
              seconds: 3,
              prompt: "Empty lot becomes a construction site.",
              first_keyframe_prompt: "Muddy empty lot.",
              last_keyframe_prompt: "Cleared foundation marks.",
              reference_prompt: "Realistic construction TikTok.",
            },
          ],
        }) +
        "\n```",
      { fallbackModel: "bytedance/seedance-2.0-fast" },
    );

    expect(parsed.shots).toHaveLength(1);
    expect(parsed.shots[0]).toMatchObject({
      title: "Hook",
      seconds: 3,
      prompt: "Empty lot becomes a construction site.",
      firstKeyframePrompt: "Muddy empty lot.",
      lastKeyframePrompt: "Cleared foundation marks.",
      referencePrompt: "Realistic construction TikTok.",
      model: "bytedance/seedance-2.0-fast",
    });
  });

  test("rejects malformed AI storyboard JSON", () => {
    expect(() => parseStoryboardDraftResponse('{"shots":[{"title":"missing prompt"}]}')).toThrow("prompt");
  });

  test("rejects shot durations outside the video model catalog envelope", () => {
    const [minSeconds, maxSeconds] = VIDEO_DURATION_BOUNDS_SECONDS;
    const withSeconds = (seconds: number) => JSON.stringify({ shots: [{ prompt: "A shot.", seconds }] });

    // A value the API accepts but no catalog model can render is rejected here
    // rather than at enqueue, after the draft has already been persisted.
    expect(() => parseStoryboardDraftResponse(withSeconds(maxSeconds + 1))).toThrow(
      `between ${minSeconds} and ${maxSeconds}`,
    );
    expect(() => parseStoryboardDraftResponse(withSeconds(minSeconds - 1))).toThrow(
      `between ${minSeconds} and ${maxSeconds}`,
    );
    expect(parseStoryboardDraftResponse(withSeconds(maxSeconds)).shots[0]?.seconds).toBe(maxSeconds);
  });

  test("uses a dedicated storyboard model env before generic fallbacks", () => {
    expect(storyboardDraftModelFromEnv({ VIDEO_STORYBOARD_MODEL: "openai/story", AGENT_MODEL: "ignored" })).toBe(
      "openai/story",
    );
    expect(storyboardDraftModelFromEnv({ AGENT_MODEL: "openai/agent" })).toBe("openai/agent");
  });

  test("distributes shot seconds within the total duration and per-clip cap", () => {
    expect(distributeShotSeconds(15, 5)).toEqual([3, 3, 3, 3, 3]);
    expect(distributeShotSeconds(15, 4)).toEqual([4, 4, 4, 3]);
    expect(distributeShotSeconds(30, 2)).toEqual([8, 8]);
  });

  test("never emits a shot shorter than the catalog floor its own parser enforces", () => {
    const [minSeconds] = VIDEO_DURATION_BOUNDS_SECONDS;
    // A short project used to be split into 1s shots that optionalShotSeconds
    // then rejected, so the server returned a draft it could not apply.
    for (const [totalSeconds, shotCount] of [
      [3, 3],
      [5, 3],
      [9, 5],
      [15, 8],
    ] as const) {
      const distributed = distributeShotSeconds(totalSeconds, shotCount);
      for (const seconds of distributed) {
        expect(seconds).toBeGreaterThanOrEqual(minSeconds);
      }
      expect(distributed.reduce((sum, seconds) => sum + seconds, 0)).toBeLessThanOrEqual(totalSeconds);
    }
  });

  test("the drafting prompt advertises the same floor the parser enforces", () => {
    const [minSeconds] = VIDEO_DURATION_BOUNDS_SECONDS;
    const prompt = buildStoryboardDraftPrompt({
      brief: "a short product reel",
      durationSeconds: 3,
      shotCount: 3,
      defaultModel: "google/veo-3.1-lite",
    } as never);
    expect(prompt).not.toContain("seconds value must be 1-");
    const advertised = prompt.match(/seconds value must be (\d+)-/)?.[1];
    expect(Number(advertised)).toBeGreaterThanOrEqual(minSeconds);
    expect(prompt).not.toMatch(/"seconds":\s*1\b/);
  });

  test("normalizes AI draft duration so the generated clips stay within the target", () => {
    const result = normalizeStoryboardDraftResult(
      {
        model: "openai/gpt-4o-mini",
        note: "draft",
        shots: Array.from({ length: 6 }, (_, index) => ({
          title: `Shot ${index + 1}`,
          prompt: `Prompt ${index + 1}`,
          seconds: 8,
        })),
      },
      {
        title: "CEO Demo",
        objective: "Show the build",
        platform: "tiktok",
        durationSeconds: 15,
        shotCount: 5,
        defaultModel: "bytedance/seedance-2.0-fast",
        frameMode: "keyframes_and_reference",
      },
    );

    expect(result.shots).toHaveLength(5);
    expect(result.shots.map((shot) => shot.seconds)).toEqual([3, 3, 3, 3, 3]);
    expect(result.shots.reduce((sum, shot) => sum + (shot.seconds ?? 0), 0)).toBeLessThanOrEqual(15);
    expect(result.shots[0]?.model).toBe("bytedance/seedance-2.0-fast");
  });

  test("a gateway page with a success status is named, not thrown as a JSON parse error", async () => {
    const page = new Response("<!DOCTYPE html><html><head><title>Sign in</title></head></html>", {
      status: 200,
      headers: { "Content-Type": "text/html" },
    });
    const failure = await draftStoryboardWithOpenRouter(
      {
        title: "CEO Demo",
        objective: "Show the build",
        platform: "tiktok",
        durationSeconds: 15,
        shotCount: 5,
        defaultModel: "bytedance/seedance-2.0-fast",
        frameMode: "keyframes_and_reference",
      },
      { apiKey: "test-key", fetchImpl: (async () => page) as unknown as typeof fetch },
    ).catch((error: Error) => error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe(
      "OpenRouter storyboard draft failed: The service answered HTTP 200 with an HTML page (text/html) instead of JSON.",
    );
  });
});
