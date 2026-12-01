import { describe, expect, test } from "bun:test";
import { trendDescriptionSnippet } from "../trend-description-snippet";

const MAX_CHARS = 240;

const withDescription = (description: unknown) => ({ metadata: { description } });

describe("trendDescriptionSnippet", () => {
  test("keeps the first two sentences", () => {
    expect(
      trendDescriptionSnippet(withDescription("A bold landing page. Built in one chat! Third sentence? Fourth.")),
    ).toBe("A bold landing page. Built in one chat!");
  });

  test("does not split on decimals or inner dots", () => {
    expect(trendDescriptionSnippet(withDescription("Made with v2.5 and site.com links. Second one. Third."))).toBe(
      "Made with v2.5 and site.com links. Second one.",
    );
  });

  test("keeps closing quotes with their sentence and treats an ellipsis as an end", () => {
    expect(trendDescriptionSnippet(withDescription('He said "wow." Then… left. Done.'))).toBe('He said "wow." Then…');
  });

  test("uses the whole text when there is no sentence punctuation", () => {
    expect(trendDescriptionSnippet(withDescription("a moody portfolio with no punctuation"))).toBe(
      "a moody portfolio with no punctuation",
    );
  });

  test("collapses newlines and runs of whitespace into single spaces", () => {
    expect(trendDescriptionSnippet(withDescription("  First line.\n\n  Second   line.\nThird."))).toBe(
      "First line. Second line.",
    );
  });

  test("cuts long text at a word boundary with an ellipsis", () => {
    const long = `${"word ".repeat(100)}end`;
    const snippet = trendDescriptionSnippet(withDescription(long)) ?? "";
    expect(snippet.length).toBeLessThanOrEqual(MAX_CHARS + 1);
    expect(snippet.endsWith("word…")).toBe(true);
  });

  test("cuts a single unbroken token without looping", () => {
    const snippet = trendDescriptionSnippet(withDescription("x".repeat(500))) ?? "";
    expect(snippet).toBe(`${"x".repeat(MAX_CHARS)}…`);
  });

  test("returns null for empty, whitespace-only, non-string or missing descriptions", () => {
    expect(trendDescriptionSnippet(withDescription(""))).toBeNull();
    expect(trendDescriptionSnippet(withDescription("   \n "))).toBeNull();
    expect(trendDescriptionSnippet(withDescription(42))).toBeNull();
    expect(trendDescriptionSnippet({ metadata: null })).toBeNull();
    expect(trendDescriptionSnippet({})).toBeNull();
  });

  test("falls back to the summary key like the detail page", () => {
    expect(trendDescriptionSnippet({ metadata: { summary: "From the summary. Yes. No." } })).toBe(
      "From the summary. Yes.",
    );
  });
});
