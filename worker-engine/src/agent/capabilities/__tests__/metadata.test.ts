import { describe, expect, test } from "bun:test";
import { extractPromptReferenceUrls, skillsForAgents } from "../metadata.ts";

describe("capability skill metadata", () => {
  test("maps writing-focused agents to the humanizer handbook", () => {
    expect(skillsForAgents(["copywriter"])).toContain("humanizer");
    expect(skillsForAgents(["doc-writer"])).toContain("humanizer");
  });

  test("maps code and writing agents to the skill-creation handbook", () => {
    expect(skillsForAgents(["code-builder"])).toContain("skill-creation");
    expect(skillsForAgents(["doc-writer"])).toContain("skill-creation");
    expect(skillsForAgents(["workspace-reviewer"])).toContain("skill-creation");
  });

  test("maps curated Gstack skills to safe specialist agents", () => {
    expect(skillsForAgents(["workspace-reviewer"])).toContain("gstack-plan-eng-review");
    expect(skillsForAgents(["workspace-reviewer"])).toContain("gstack-autoplan");
    expect(skillsForAgents(["web-app-builder"])).toContain("gstack-plan-devex-review");
    expect(skillsForAgents(["code-builder"])).toContain("gstack-spec");
    expect(skillsForAgents(["designer"])).toContain("gstack-plan-design-review");
    expect(skillsForAgents(["quality-reviewer"])).toContain("gstack-review");
  });

  test("maps Fusion handbook to code and review agents", () => {
    expect(skillsForAgents(["code-builder"])).toContain("agent-fusion");
    expect(skillsForAgents(["workspace-reviewer"])).toContain("agent-fusion");
    expect(skillsForAgents(["designer"])).not.toContain("agent-fusion");
  });

  test("maps programmatic video agents to the Remotion video handbook", () => {
    expect(skillsForAgents(["motion-designer"])).toContain("remotion-video");
    expect(skillsForAgents(["code-builder"])).toContain("remotion-video");
  });
});

describe("extractPromptReferenceUrls", () => {
  test("pulls an explicit http(s) URL out of a brand-import prompt", () => {
    expect(
      extractPromptReferenceUrls("Add brand assets from https://www.cerebras.ai/ and build a 2-slide deck"),
    ).toEqual(["https://www.cerebras.ai/"]);
  });

  test("strips trailing punctuation that hugs the URL", () => {
    expect(extractPromptReferenceUrls("Use the style of https://stripe.com/payments, please.")).toEqual([
      "https://stripe.com/payments",
    ]);
  });

  test("dedupes repeats and preserves first-seen order, capped", () => {
    expect(extractPromptReferenceUrls("https://a.com then https://b.com then https://a.com again")).toEqual([
      "https://a.com",
      "https://b.com",
    ]);
  });

  test("ignores bare domains and non-http schemes — only explicit links count", () => {
    expect(extractPromptReferenceUrls("build a pricing page for cerebras.ai")).toEqual([]);
    expect(extractPromptReferenceUrls("connect ftp://files.example.com")).toEqual([]);
    expect(extractPromptReferenceUrls(undefined)).toEqual([]);
  });
});
