import { describe, expect, test } from "bun:test";
import { isNoisyTextSnippet } from "../activity-filters";

describe("isNoisyTextSnippet", () => {
  test("hides empty / whitespace-only snippets", () => {
    expect(isNoisyTextSnippet("")).toBe(true);
    expect(isNoisyTextSnippet("   ")).toBe(true);
    expect(isNoisyTextSnippet("\n\t")).toBe(true);
  });

  test("hides structured-handoff delimiters", () => {
    expect(isNoisyTextSnippet("=== VARIANT 0 ===")).toBe(true);
    expect(isNoisyTextSnippet("=== UX DESIGN HANDOFF ===")).toBe(true);
    expect(isNoisyTextSnippet("=== CONTENT STRATEGY HANDOFF ===")).toBe(true);
    expect(isNoisyTextSnippet("== short ==")).toBe(true);
  });

  test("hides agent apologies / tool-choice self-talk (straight apostrophe)", () => {
    expect(isNoisyTextSnippet("I don't have a filesystem Write tool")).toBe(true);
    expect(isNoisyTextSnippet("I can't use browse_url")).toBe(true);
    expect(isNoisyTextSnippet("I'll use generate_image")).toBe(true);
    expect(isNoisyTextSnippet("I will call score_html")).toBe(true);
    expect(isNoisyTextSnippet("I cannot have this")).toBe(true);
  });

  test("hides agent apologies with curly apostrophe (models emit both)", () => {
    expect(isNoisyTextSnippet("I don\u2019t have a filesystem Write tool")).toBe(true);
    expect(isNoisyTextSnippet("I\u2019ll use generate_image")).toBe(true);
  });

  test("hides 'Let me…' and 'I need to…' openers", () => {
    expect(isNoisyTextSnippet("Let me think about this")).toBe(true);
    expect(isNoisyTextSnippet("I need to check the brief")).toBe(true);
    expect(isNoisyTextSnippet("I'll need to fetch more context")).toBe(true);
  });

  test("keeps real content the user would want to see", () => {
    expect(isNoisyTextSnippet("Pop-art comic book hero shot")).toBe(false);
    expect(isNoisyTextSnippet("Research complete")).toBe(false);
    expect(isNoisyTextSnippet("Designing for a young audience that values minimalism")).toBe(false);
    expect(isNoisyTextSnippet("The brand tokens are now locked")).toBe(false);
  });
});
