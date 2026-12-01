import { describe, expect, test } from "bun:test";
import { getVideoModelCapabilities, supportsVideoDuration } from "../imagegen/video-model-capabilities.ts";
import {
  VIDEO_ASPECT_RATIOS,
  VIDEO_DURATION_BOUNDS_SECONDS,
  VIDEO_MODEL_LIMITS,
} from "../imagegen/video-model-limits.ts";
import { VIDEO_STUDIO_TOOL_INPUT_SCHEMAS } from "../mcp-video-studio.ts";

/**
 * Twelve calls in a week asked for a duration no model could produce, and the
 * schema is why: it said `positive integer` and nothing else, so the agent
 * guessed, built a shot, and learned the real answer only when generation
 * refused it a round trip later.
 *
 * The enforcement was never missing — `supportsVideoDuration` has always
 * rejected these. What was missing is the agent being told, at the one moment
 * it chooses the value.
 */
describe("the generate-shot schema states what it will accept", () => {
  const shot = VIDEO_STUDIO_TOOL_INPUT_SCHEMAS.generateShot;

  test("aspect ratio is a closed choice, not a free string", () => {
    expect(shot.aspect_ratio.safeParse("16:9").success).toBe(true);
    expect(shot.aspect_ratio.safeParse("21:9").success).toBe(false);
    expect(shot.aspect_ratio.safeParse("widescreen").success).toBe(false);
  });

  test("the offered ratios are exactly the ones the catalog accepts", () => {
    // Derived on both sides: adding a ratio to one model offers it here without
    // anyone remembering to, and removing the last user of one withdraws it.
    const fromCatalog = [...new Set(Object.values(VIDEO_MODEL_LIMITS).flatMap((limits) => limits.aspectRatios))].sort();

    expect([...VIDEO_ASPECT_RATIOS]).toEqual(fromCatalog);
  });

  test("the duration description carries the real bounds", () => {
    const description = shot.duration.description ?? "";
    const [min, max] = VIDEO_DURATION_BOUNDS_SECONDS;

    expect(description).toContain(String(min));
    expect(description).toContain(String(max));
    // It must also say the per-model set narrows further, or the agent will read
    // the outer bounds as permission to use any value inside them.
    expect(description).toMatch(/each model accepts only some/i);
  });

  test("the description names every model's own durations, derived from the catalog", () => {
    // The outer bounds alone left the agent guessing which of them this model
    // takes, and the old text told it to read a per-model list no tool on this
    // server exposes. Both sides derive from VIDEO_MODEL_LIMITS: adding a model
    // or changing its durations fails here until the description follows.
    const description = shot.duration.description ?? "";

    for (const [model, limits] of Object.entries(VIDEO_MODEL_LIMITS)) {
      expect(description).toContain(model);
      const expected = limits.durations
        ? `${model}: exactly ${limits.durations.join(", ")}`
        : `${model}: ${limits.durationRange?.[0]}-${limits.durationRange?.[1]}`;
      expect(description).toContain(expected);
    }

    // And it must not order the agent to look up something nothing reports.
    expect(description).not.toMatch(/read the model's supported/i);
  });

  test("the bounds in the description are the ones enforcement uses", () => {
    // The description is only worth having if it agrees with the check. A model
    // with a discrete set must reject a value inside the outer bounds but
    // outside its own — that is the case the 12 calls hit.
    const [min, max] = VIDEO_DURATION_BOUNDS_SECONDS;
    const discreteModel = Object.keys(VIDEO_MODEL_LIMITS).find(
      (model) => (getVideoModelCapabilities(model).supportedDurationSeconds ?? null) !== null,
    );

    expect(discreteModel).toBeDefined();
    const supported = getVideoModelCapabilities(discreteModel as string).supportedDurationSeconds as readonly number[];
    const insideBoundsButUnsupported = Array.from({ length: max - min + 1 }, (_, index) => min + index).find(
      (seconds) => !supported.includes(seconds),
    );

    expect(insideBoundsButUnsupported).toBeDefined();
    const verdict = supportsVideoDuration(discreteModel as string, insideBoundsButUnsupported);
    expect(verdict.ok).toBe(false);
    expect(supportsVideoDuration(discreteModel as string, supported[0]).ok).toBe(true);
  });
});
