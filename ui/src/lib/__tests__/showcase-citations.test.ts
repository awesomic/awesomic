import { describe, expect, test } from "bun:test";
import { parseShowcaseParagraph, SHOWCASE_CATEGORY_SLUGS } from "../showcase-citations";

describe("showcase citations", () => {
  test("a paragraph of only showcase tokens becomes a row, deduplicated and capped at three", () => {
    expect(parseShowcaseParagraph("showcase:landing-page showcase:presentations showcase:videos")).toEqual([
      "landing-page",
      "presentations",
      "videos",
    ]);
    expect(
      parseShowcaseParagraph(" showcase:apps, showcase:apps,showcase:ads showcase:emails showcase:videos "),
    ).toEqual(["apps", "ads", "emails"]);
  });

  test("unknown categories are dropped; any other text keeps the paragraph as prose", () => {
    expect(parseShowcaseParagraph("showcase:podcasts showcase:videos")).toEqual(["videos"]);
    expect(parseShowcaseParagraph("showcase:podcasts")).toEqual([]);
    expect(parseShowcaseParagraph("Here are examples: showcase:videos")).toBeNull();
    expect(parseShowcaseParagraph("showcase:Videos")).toBeNull();
    expect(parseShowcaseParagraph("")).toBeNull();
  });

  test("the categories match the ones the agent's playbook allows", async () => {
    const source = await Bun.file("../worker-engine/src/agent/product-questions-prompt.ts").text();
    const block = source.slice(source.indexOf("SHOWCASE_CATEGORY_SLUGS = ["), source.indexOf("] as const;"));
    const workerSlugs = [...block.matchAll(/"([a-z0-9-]+)"/g)].map((match) => match[1]);
    expect(workerSlugs).toEqual([...SHOWCASE_CATEGORY_SLUGS]);
  });
});
