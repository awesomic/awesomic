import { describe, expect, test } from "bun:test";
import { composePrompt } from "../prompt-compose.ts";

describe("composePrompt", () => {
  test("returns the base prompt unchanged when there is no brand/objective", () => {
    expect(composePrompt({ basePrompt: "pan across a city" })).toBe("pan across a city");
    expect(composePrompt({ basePrompt: "pan", brandNotes: null, objective: null })).toBe("pan");
  });

  test("treats whitespace-only brand/objective as empty", () => {
    expect(composePrompt({ basePrompt: "pan", brandNotes: "   ", objective: "\n\t" })).toBe("pan");
  });

  test("appends brand guidance when present", () => {
    expect(composePrompt({ basePrompt: "pan", brandNotes: "warm, playful" })).toBe(
      "pan\n\nBrand guidance: warm, playful",
    );
  });

  test("appends the objective when present", () => {
    expect(composePrompt({ basePrompt: "pan", objective: "drive signups" })).toBe("pan\n\nObjective: drive signups");
  });

  test("appends both — brand guidance before objective", () => {
    expect(composePrompt({ basePrompt: "pan", brandNotes: "warm", objective: "signups" })).toBe(
      "pan\n\nBrand guidance: warm\nObjective: signups",
    );
  });

  test("trims the base prompt and the guidance fields", () => {
    expect(composePrompt({ basePrompt: "  pan  ", brandNotes: "  warm  " })).toBe("pan\n\nBrand guidance: warm");
  });
});
