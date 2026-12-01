import { describe, expect, it } from "bun:test";
import {
  adjustInsertionIndexForTextEdit,
  consumeSkillSlashTokens,
  findSkillSlashToken,
  mapIndexAfterConsumingSkillSlashTokens,
  replaceSkillSlashToken,
} from "../skill-slash";

describe("findSkillSlashToken", () => {
  it("detects a slash token at the cursor after whitespace", () => {
    expect(findSkillSlashToken("Make it /brand", 14)).toEqual({ start: 8, end: 14, query: "brand" });
  });

  it("ignores slashes inside a word or after the cursor", () => {
    expect(findSkillSlashToken("https://site.test /brand", 12)).toBeNull();
    expect(findSkillSlashToken("hello/brand", 11)).toBeNull();
  });

  it("does not treat dollar-prefixed text as a slash token", () => {
    expect(findSkillSlashToken("$ship-loop", 11)).toBeNull();
    expect(findSkillSlashToken("use $ship-loop", 14)).toBeNull();
  });
});

describe("replaceSkillSlashToken", () => {
  it("removes the token while preserving surrounding text", () => {
    expect(replaceSkillSlashToken("Make it /brand now", { start: 8, end: 14, query: "brand" })).toEqual({
      value: "Make it now",
      cursor: 8,
    });
  });
});

describe("consumeSkillSlashTokens", () => {
  it("extracts known slash skills and removes them from the prompt", () => {
    expect(consumeSkillSlashTokens("Use /brand-consistency for this /unknown page", ["brand-consistency"])).toEqual({
      value: "Use for this /unknown page",
      slugs: ["brand-consistency"],
      placements: [{ slug: "brand-consistency", insertAt: 4 }],
    });
  });

  it("deduplicates repeated skills", () => {
    expect(consumeSkillSlashTokens("/brand make it /brand", ["brand"])).toEqual({
      value: "make it",
      slugs: ["brand"],
      placements: [
        { slug: "brand", insertAt: 0 },
        { slug: "brand", insertAt: 7 },
      ],
    });
  });

  it("preserves newlines and blank lines when there is no skill token", () => {
    expect(consumeSkillSlashTokens("a\n\nb", [])).toEqual({
      value: "a\n\nb",
      slugs: [],
      placements: [],
    });
    expect(consumeSkillSlashTokens("a\nb", [])).toEqual({
      value: "a\nb",
      slugs: [],
      placements: [],
    });
  });

  it("collapses horizontal whitespace runs to a single space", () => {
    expect(consumeSkillSlashTokens("a   b", [])).toEqual({
      value: "a b",
      slugs: [],
      placements: [],
    });
    expect(consumeSkillSlashTokens("a\tb", [])).toEqual({
      value: "a b",
      slugs: [],
      placements: [],
    });
  });

  it("tidies the seam after removing an inline skill", () => {
    expect(consumeSkillSlashTokens("a /design b", ["design"])).toEqual({
      value: "a b",
      slugs: ["design"],
      placements: [{ slug: "design", insertAt: 2 }],
    });
  });

  it("drops the space before a newline while keeping the skill placement", () => {
    expect(consumeSkillSlashTokens("a /design\n\nb", ["design"])).toEqual({
      value: "a\n\nb",
      slugs: ["design"],
      placements: [{ slug: "design", insertAt: 3 }],
    });
  });

  it("trims trailing whitespace including newlines", () => {
    expect(consumeSkillSlashTokens("a\n\n", [])).toEqual({
      value: "a",
      slugs: [],
      placements: [],
    });
    expect(consumeSkillSlashTokens("a \n \t", [])).toEqual({
      value: "a",
      slugs: [],
      placements: [],
    });
  });
});

describe("adjustInsertionIndexForTextEdit", () => {
  it("moves an insertion point when text is inserted before it", () => {
    expect(adjustInsertionIndexForTextEdit("world", "hello world", 0)).toBe(6);
  });

  it("moves an insertion point when text before it is deleted", () => {
    expect(adjustInsertionIndexForTextEdit("hello world", "world", 6)).toBe(0);
  });

  it("keeps an insertion point stable when editing after it", () => {
    expect(adjustInsertionIndexForTextEdit("hello", "hello world", 2)).toBe(2);
  });
});

describe("mapIndexAfterConsumingSkillSlashTokens", () => {
  it("maps selected skill positions after inline slash tokens are removed", () => {
    expect(mapIndexAfterConsumingSkillSlashTokens("/brand Use this", ["brand"], 7)).toBe(0);
  });
});
