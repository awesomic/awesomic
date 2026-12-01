import { describe, expect, test } from "bun:test";
import { AGENT_MODELS_BY_PROVIDER } from "../../turn-start.ts";
import { resolveNaturalAgentModelSelection } from "../model-selection.ts";

function resolve(text: string): { model: string; consumed: string } | null {
  const selection = resolveNaturalAgentModelSelection(text, 0);
  return selection ? { model: selection.model, consumed: text.slice(0, selection.end) } : null;
}

describe("natural Agent Fusion model selection", () => {
  test.each([
    [" astra 6 review this", "gpt-6-astra", " astra 6"],
    [" GPT-6 Astra review this", "gpt-6-astra", " GPT-6 Astra"],
    [" using gpt 6, review this", "gpt-6-astra", " using gpt 6"],
    [" with astra review this", "gpt-6-astra", " with astra"],
    [" sol 5.6 review this", "gpt-6.1-sol", " sol 5.6"],
    [" 5.6 sol review this", "gpt-6.1-sol", " 5.6 sol"],
    [" using GPT-5.6 Sol, review this", "gpt-6.1-sol", " using GPT-5.6 Sol"],
    [" model: gpt-5.6 review this", "gpt-6.1-sol", " model: gpt-5.6"],
    [" terra 5.6 review this", "gpt-6.1-terra", " terra 5.6"],
    [" GPT-6.1 Terra review this", "gpt-6.1-terra", " GPT-6.1 Terra"],
    [" with terra review this", "gpt-6.1-terra", " with terra"],
    [" luna 5.6 review this", "gpt-6-luna", " luna 5.6"],
    [" GPT 5.5 review this", "gpt-6.1-sol", " GPT 5.5"],
    [" GPT-6.1 Sol review this", "gpt-6.1-sol", " GPT-6.1 Sol"],
    [" with sol review this", "gpt-6.1-sol", " with sol"],
    [" GPT-6 Luna review this", "gpt-6-luna", " GPT-6 Luna"],
    [" with luna review this", "gpt-6-luna", " with luna"],
    [" spark 5.3 review this", "gpt-6-luna", " spark 5.3"],
    [" Opus 5.5 review this", "claude-opus-5-5", " Opus 5.5"],
    [" Opus 5 review this", "claude-opus-5-5", " Opus 5"],
    [" with opus review this", "claude-opus-5-5", " with opus"],
    [" with Sonnet 5 review this", "claude-sonnet-5-5", " with Sonnet 5"],
    [" Sonnet 5.5 review this", "claude-sonnet-5-5", " Sonnet 5.5"],
    [" with haiku review this", "claude-haiku-5-5", " with haiku"],
    [" Haiku 5.5 review this", "claude-haiku-5-5", " Haiku 5.5"],
    [" Fable 5.2 review this", "claude-fable-5-2", " Fable 5.2"],
    [" Fable 5.1 review this", "claude-fable-5-2", " Fable 5.1"],
    [" Fable 5 review this", "claude-fable-5-2", " Fable 5"],
    [" Haiku 4.5 review this", "claude-haiku-5-5", " Haiku 4.5"],
  ])("resolves %s", (text, model, consumed) => {
    expect(resolve(text)).toEqual({ model, consumed });
  });

  test("accepts canonical ids with flexible separators and case", () => {
    expect(resolve(" GPT_5_6_SOL review")).toEqual({
      model: "gpt-6.1-sol",
      consumed: " GPT_5_6_SOL",
    });
    expect(resolve(" claude/opus/5 review")).toEqual({
      model: "claude-opus-5-5",
      consumed: " claude/opus/5",
    });
  });

  test("uses the longest known alias and leaves ordinary task wording untouched", () => {
    expect(resolve(" sol 5.6 review")).toEqual({ model: "gpt-6.1-sol", consumed: " sol 5.6" });
    expect(resolve(" review the 5.6 migration")).toBeNull();
    expect(resolve(" use the existing model picker")).toBeNull();
  });

  test("requires a version or explicit model glue for otherwise ordinary words and numbers", () => {
    expect(resolve(" fable about a moonlit city")).toBeNull();
    expect(resolve(" astra the brand launch")).toBeNull();
    expect(resolve(" sonnet about the launch")).toBeNull();
    expect(resolve(" 5.6 migration plan")).toBeNull();
    expect(resolve(" with fable review this")).toEqual({
      model: "claude-fable-5-2",
      consumed: " with fable",
    });
    expect(resolve(" model 5.6 review this")).toEqual({
      model: "gpt-6.1-sol",
      consumed: " model 5.6",
    });
  });

  test("only resolves models present in the backend provider catalog", () => {
    const knownModels = new Set(Object.values(AGENT_MODELS_BY_PROVIDER).flat());
    for (const text of [
      "gpt-6-astra",
      "gpt-6.1-sol",
      "gpt-6-luna",
      "gpt-6.1-terra",
      "gpt-5.5",
      "gpt-5.6-sol",
      "gpt-5.6-terra",
      "gpt-5.6-luna",
      "gpt-5.3-codex",
      "claude-fable-5",
      "claude-fable-5-1",
      "claude-fable-5-2",
      "claude-opus-5",
      "claude-opus-5-5",
      "claude-sonnet-5",
      "claude-sonnet-5-5",
      "claude-haiku-4-5",
      "claude-haiku-5-5",
    ]) {
      const selection = resolveNaturalAgentModelSelection(` ${text} review`, 0);
      expect(selection).not.toBeNull();
      expect(knownModels.has(selection?.model ?? "")).toBe(true);
    }
  });
});
