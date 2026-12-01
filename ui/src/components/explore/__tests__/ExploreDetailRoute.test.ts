import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import type { Skill } from "@/api/skills";
import { PromptDetailBody } from "../detail/PromptDetailBody";
import { loadExplorePrompt, parseExploreDetailPath } from "../ExploreDetailRoute";

describe("parseExploreDetailPath", () => {
  test("reads every Explore detail type and decodes its key", () => {
    expect(parseExploreDetailPath("/explore/p/91919191-0000-4000-8000-000000000001")).toEqual({
      type: "p",
      key: "91919191-0000-4000-8000-000000000001",
    });
    expect(parseExploreDetailPath("/explore/skills/brand-guidelines")).toEqual({
      type: "skills",
      key: "brand-guidelines",
    });
    expect(parseExploreDetailPath("/explore/prompts/hero%20headline/")).toEqual({
      type: "prompts",
      key: "hero headline",
    });
    expect(parseExploreDetailPath("/explore/apps/googlecalendar")).toEqual({ type: "apps", key: "googlecalendar" });
    expect(parseExploreDetailPath("/explore/agents/claude-fable-5-1")).toEqual({
      type: "agents",
      key: "claude-fable-5-1",
    });
  });

  test("opens no popup for the feed, unknown types or malformed keys", () => {
    expect(parseExploreDetailPath("/explore")).toBeNull();
    expect(parseExploreDetailPath("/explore/trends/x")).toBeNull();
    expect(parseExploreDetailPath("/explore/skills/a/b")).toBeNull();
    expect(parseExploreDetailPath("/explore/skills/%E0%A4%A")).toBeNull();
  });
});

describe("loadExplorePrompt", () => {
  const prompt = {
    id: "p1",
    slug: "hero-headline",
    kind: "prompt",
    latestVersionId: "v1",
    files: [],
  } as unknown as Skill;
  const text = { path: "SKILL.md", content: "Write five hero headlines.", size: 26 };

  test("fills the prompt text from its latest version's files", async () => {
    const versions: Array<string | null | undefined> = [];
    const loaded = await loadExplorePrompt("hero-headline", {
      getSkill: async () => prompt,
      getSkillFiles: async (slug, versionId) => {
        versions.push(versionId);
        return { skillId: "p1", slug, entrypoint: "SKILL.md", files: [text] };
      },
    });
    expect(loaded?.files).toEqual([text]);
    expect(versions).toEqual(["v1"]);
  });

  test("shows no prompt for a skill or a missing key", async () => {
    const getSkillFiles = async () => {
      throw new Error("files should not load");
    };
    expect(await loadExplorePrompt("x", { getSkill: async () => ({ ...prompt, kind: "skill" }), getSkillFiles })).toBe(
      null,
    );
    expect(await loadExplorePrompt("x", { getSkill: async () => null, getSkillFiles })).toBe(null);
  });

  test("still shows the prompt, without its text, when its files fail to load", async () => {
    const loaded = await loadExplorePrompt("hero-headline", {
      getSkill: async () => prompt,
      getSkillFiles: async () => {
        throw new Error("files unavailable");
      },
    });
    expect(loaded).toMatchObject({ id: "p1", files: [] });
  });
});

describe("PromptDetailBody", () => {
  const prompt = {
    id: "p1",
    slug: "hero-headline",
    name: "Hero headline",
    description: "Five headlines",
    kind: "prompt",
    visibility: "team",
    sourceKind: "manual",
    category: "Prompts",
    likesCount: 0,
    likedByMe: false,
    createdBy: null,
    latestVersionId: "v1",
    coverUrl: null,
    coverPosterUrl: null,
    files: [],
  } as unknown as Skill;
  const render = (files: Skill["files"]) =>
    renderToStaticMarkup(
      createElement(MemoryRouter, null, createElement(PromptDetailBody, { prompt: { ...prompt, files } })),
    );
  const useButton = (html: string) => html.match(/<button[^>]*>Use in message<\/button>/)?.[0] ?? "";

  test("disables Use in message when the prompt text is missing, so no empty prompt is attached", () => {
    const html = render([]);
    expect(useButton(html)).toContain('disabled=""');
    expect(html).toContain("The prompt text couldn&#x27;t be loaded.");
  });

  test("offers Use in message once the prompt has text", () => {
    const html = render([{ path: "SKILL.md", content: "Write five hero headlines.", size: 26 }]);
    expect(useButton(html)).not.toBe("");
    expect(useButton(html)).not.toContain('disabled=""');
    expect(html).toContain("Write five hero headlines.");
  });
});
