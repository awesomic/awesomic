import { describe, expect, test } from "bun:test";
import {
  AGENT_TAG_HANDLES,
  buildPromptWithoutLeadingAgentTags,
  getLeadingAgentTagOccurrences,
  parseAgentTagOccurrences,
} from "../agent-tags.ts";
import { createAgentCallInput } from "../contract.ts";

const deterministicIds = {
  createOccurrenceId: (tag: string, index: number) => `occ-${index}-${tag}`,
};

describe("agent tag parser", () => {
  test("parses leading, multiple, and duplicate tags without deduping", () => {
    const parsed = parseAgentTagOccurrences(
      "@codex/gpt-6.1-sol @codex @claude/claude-opus-5-5 review this",
      deterministicIds,
    );

    expect(parsed.occurrences).toEqual([
      {
        occurrenceId: "occ-0-codex",
        tag: "codex",
        rawText: "@codex/gpt-6.1-sol",
        index: 0,
        model: "gpt-6.1-sol",
      },
      { occurrenceId: "occ-19-codex", tag: "codex", rawText: "@codex", index: 19 },
      {
        occurrenceId: "occ-26-claude",
        tag: "claude",
        rawText: "@claude/claude-opus-5-5",
        index: 26,
        model: "claude-opus-5-5",
      },
    ]);
    expect(parsed.unknownTags).toEqual([]);
  });

  test("resolves natural model wording after each leading provider tag", () => {
    const parsed = parseAgentTagOccurrences(
      "@codex sol 5.6 @codex @claude with Opus 5.5 compare the options",
      deterministicIds,
    );

    expect(parsed.occurrences.map(({ tag, model, rawText }) => ({ tag, model, rawText }))).toEqual([
      { tag: "codex", model: "gpt-6.1-sol", rawText: "@codex sol 5.6" },
      { tag: "codex", model: undefined, rawText: "@codex" },
      { tag: "claude", model: "claude-opus-5-5", rawText: "@claude with Opus 5.5" },
    ]);
    expect(buildPromptWithoutLeadingAgentTags(parsed.prompt, parsed.occurrences)).toBe("compare the options");
  });

  test("keeps bare tags on provider defaults and ordinary prompt text intact", () => {
    const parsed = parseAgentTagOccurrences("@codex review the 5.6 migration", deterministicIds);

    expect(parsed.occurrences).toEqual([{ occurrenceId: "occ-0-codex", tag: "codex", rawText: "@codex", index: 0 }]);
    expect(buildPromptWithoutLeadingAgentTags(parsed.prompt, parsed.occurrences)).toBe("review the 5.6 migration");
  });

  test("does not consume ordinary version or prose words as an implicit model", () => {
    const codex = parseAgentTagOccurrences("@codex 5.6 migration plan", deterministicIds);
    const claude = parseAgentTagOccurrences("@claude fable about a moonlit city", deterministicIds);

    expect(codex.occurrences[0]).toEqual({
      occurrenceId: "occ-0-codex",
      tag: "codex",
      rawText: "@codex",
      index: 0,
    });
    expect(buildPromptWithoutLeadingAgentTags(codex.prompt, codex.occurrences)).toBe("5.6 migration plan");
    expect(claude.occurrences[0]).toEqual({
      occurrenceId: "occ-0-claude",
      tag: "claude",
      rawText: "@claude",
      index: 0,
    });
    expect(buildPromptWithoutLeadingAgentTags(claude.prompt, claude.occurrences)).toBe("fable about a moonlit city");
  });

  test("recognizes a natural provider mismatch so existing validation can fail closed", () => {
    const parsed = parseAgentTagOccurrences("@codex Opus 5 review", deterministicIds);

    expect(parsed.occurrences[0]).toMatchObject({
      tag: "codex",
      model: "claude-opus-5-5",
      rawText: "@codex Opus 5",
    });
  });

  test("preserves tag order when tags appear mid-prompt", () => {
    const parsed = parseAgentTagOccurrences("ask @claude then @codex to compare", deterministicIds);

    expect(parsed.occurrences.map((occurrence) => occurrence.tag)).toEqual(["claude", "codex"]);
    expect(parsed.occurrences.map((occurrence) => occurrence.index)).toEqual([4, 17]);
  });

  test("does not match email addresses, urls, inline code, or fenced code blocks", () => {
    const parsed = parseAgentTagOccurrences(
      [
        "Email name@codex.test and visit https://example.com/@claude.",
        "Inline `@codex` should stay literal.",
        "```",
        "@claude",
        "```",
        "@codex should run",
      ].join("\n"),
      deterministicIds,
    );

    expect(parsed.occurrences).toHaveLength(1);
    expect(parsed.occurrences[0]).toMatchObject({ tag: "codex", rawText: "@codex" });
    expect(parsed.occurrences[0]?.index).toBe(parsed.prompt.lastIndexOf("@codex"));
  });

  test("tracks unknown tags without dispatching them", () => {
    const parsed = parseAgentTagOccurrences("@codex @neo @claude", deterministicIds);

    expect(parsed.occurrences.map((occurrence) => occurrence.tag)).toEqual(["codex", "claude"]);
    expect(parsed.unknownTags).toEqual([{ rawText: "@neo", tag: "neo", index: 7 }]);
  });

  test("builds the shared prompt by removing only leading known tags", () => {
    const parsed = parseAgentTagOccurrences("@codex @codex review @claude later", deterministicIds);

    expect(buildPromptWithoutLeadingAgentTags(parsed.prompt, parsed.occurrences)).toBe("review @claude later");
  });

  test("returns only the known tags at the start of the prompt", () => {
    const parsed = parseAgentTagOccurrences("  @codex @claude compare with @codex later", deterministicIds);

    expect(
      getLeadingAgentTagOccurrences(parsed.prompt, parsed.occurrences).map((occurrence) => occurrence.rawText),
    ).toEqual(["@codex", "@claude"]);
  });

  test("treats a `:mode` suffix as literal prompt text (no tag-grammar mode), matching the frontend parser", () => {
    const parsed = parseAgentTagOccurrences("@codex:write apply the fix", deterministicIds);

    // Only `@codex` is the tag; `:write` is ordinary text on BOTH parsers, so the
    // composer highlight and the dispatched occurrence agree (no silent write).
    expect(parsed.occurrences).toEqual([{ occurrenceId: "occ-0-codex", tag: "codex", rawText: "@codex", index: 0 }]);
    expect(buildPromptWithoutLeadingAgentTags(parsed.prompt, parsed.occurrences)).toBe(":write apply the fix");
  });

  test("an explicit tag naming a retired model runs the model that replaced it", () => {
    const parsed = parseAgentTagOccurrences(
      "@claude/claude-opus-5 @claude/claude-fable-5 @codex/gpt-5.5 @codex/gpt-5.6-sol @codex/gpt-5.6-luna review",
      deterministicIds,
    );

    expect(parsed.occurrences.map(({ tag, model, rawText }) => ({ tag, model, rawText }))).toEqual([
      { tag: "claude", model: "claude-opus-5-5", rawText: "@claude/claude-opus-5" },
      { tag: "claude", model: "claude-fable-5-2", rawText: "@claude/claude-fable-5" },
      { tag: "codex", model: "gpt-6.1-sol", rawText: "@codex/gpt-5.5" },
      { tag: "codex", model: "gpt-6.1-sol", rawText: "@codex/gpt-5.6-sol" },
      { tag: "codex", model: "gpt-6-luna", rawText: "@codex/gpt-5.6-luna" },
    ]);
    for (const occurrence of parsed.occurrences) {
      const { occurrenceId, tag, model } = occurrence;
      expect(() => createAgentCallInput({ occurrenceId, provider: tag, model, prompt: "review" })).not.toThrow();
    }
  });

  test("captures unknown and provider-mismatched explicit models for fail-closed validation", () => {
    const parsed = parseAgentTagOccurrences("@codex/claude-opus-5-5 @claude/not-a-model review", deterministicIds);

    expect(parsed.occurrences.map(({ tag, model, rawText }) => ({ tag, model, rawText }))).toEqual([
      { tag: "codex", model: "claude-opus-5-5", rawText: "@codex/claude-opus-5-5" },
      { tag: "claude", model: "not-a-model", rawText: "@claude/not-a-model" },
    ]);
    expect(buildPromptWithoutLeadingAgentTags(parsed.prompt, parsed.occurrences)).toBe("review");
  });

  test("keeps every slash qualifier explicit while leaving punctuation readable", () => {
    const parsed = parseAgentTagOccurrences(
      "@codex/ @codex//bad @codex/GPT-6.1-SOL @codex/gpt-6.1-sol/ @codex/gpt-6.1-sol, review",
      deterministicIds,
    );

    expect(parsed.occurrences.map(({ rawText, model }) => ({ rawText, model }))).toEqual([
      { rawText: "@codex/", model: "" },
      { rawText: "@codex//bad", model: "/bad" },
      { rawText: "@codex/GPT-6.1-SOL", model: "GPT-6.1-SOL" },
      { rawText: "@codex/gpt-6.1-sol/", model: "gpt-6.1-sol/" },
      { rawText: "@codex/gpt-6.1-sol", model: "gpt-6.1-sol" },
    ]);
    expect(buildPromptWithoutLeadingAgentTags(parsed.prompt, parsed.occurrences)).toBe("review");

    const period = parseAgentTagOccurrences("@codex/gpt-6.1-sol. review", deterministicIds);
    expect(period.occurrences[0]).toMatchObject({ rawText: "@codex/gpt-6.1-sol", model: "gpt-6.1-sol" });
    expect(buildPromptWithoutLeadingAgentTags(period.prompt, period.occurrences)).toBe("review");
  });

  test("strips leading separator punctuation left by removed tags from the child prompt", () => {
    const comma = parseAgentTagOccurrences("@codex, review this", deterministicIds);
    expect(buildPromptWithoutLeadingAgentTags(comma.prompt, comma.occurrences)).toBe("review this");

    const dash = parseAgentTagOccurrences("@codex — fix the bug", deterministicIds);
    expect(buildPromptWithoutLeadingAgentTags(dash.prompt, dash.occurrences)).toBe("fix the bug");
  });

  test("parses adjacent tags with no separating whitespace as two leading occurrences", () => {
    const parsed = parseAgentTagOccurrences("@codex@claude compare", deterministicIds);

    expect(parsed.occurrences.map((occurrence) => occurrence.tag)).toEqual(["codex", "claude"]);
    expect(getLeadingAgentTagOccurrences(parsed.prompt, parsed.occurrences)).toHaveLength(2);
    expect(buildPromptWithoutLeadingAgentTags(parsed.prompt, parsed.occurrences)).toBe("compare");
  });

  test("ignores agent handles inside person and project mention tokens", () => {
    const person = "[@claude](/u/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb)";
    const project = "[@Codex](/projects/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa)";
    const parsed = parseAgentTagOccurrences(`${person} please review ${project} with @codex`, deterministicIds);

    expect(parsed.occurrences.map((occurrence) => occurrence.rawText)).toEqual(["@codex"]);
    expect(parsed.unknownTags).toEqual([]);
    // A malformed token (not a full mention) is ordinary text and still tags the agent.
    expect(parseAgentTagOccurrences("[@claude](/u/not-a-uuid)", deterministicIds).occurrences).toHaveLength(1);
  });

  test("exports the stable Release 1 handles", () => {
    expect(AGENT_TAG_HANDLES).toEqual(["codex", "claude"]);
  });
});
