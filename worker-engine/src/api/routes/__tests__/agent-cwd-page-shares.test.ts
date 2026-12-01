import { describe, expect, test } from "bun:test";
import { createSharedPageLoads, SHARED_PAGES_WALK_MAX_FILES } from "../agent-cwd-page-shares.ts";

function project(files: Record<string, string>) {
  const reads: string[] = [];
  const readText = async (path: string) => {
    reads.push(path);
    return files[path] ?? null;
  };
  return { readText, reads };
}

describe("createSharedPageLoads", () => {
  test("every shared page shares what it loads, however many pages the session shares", async () => {
    const files: Record<string, string> = {};
    const pages = Array.from({ length: 60 }, (_, i) => `pages/p${i}.html`);
    for (const [i, page] of pages.entries()) files[page] = `<img src="../images/p${i}.png">`;
    const { readText } = project(files);

    const loads = await createSharedPageLoads()("s1", [...pages, "brief.md"], readText);

    expect(loads.has("images/p0.png")).toBe(true);
    expect(loads.has("images/p59.png")).toBe(true);
    expect(loads.size).toBe(60);
  });

  test("a stylesheet several pages share is read once, and a repeat request reads nothing", async () => {
    const { readText, reads } = project({
      "a.html": '<link rel="stylesheet" href="kit.css">',
      "b.html": '<link rel="stylesheet" href="kit.css">',
      "kit.css": "body { background: url(bg.png); }",
    });
    const loads = createSharedPageLoads();

    expect([...(await loads("s1", ["a.html", "b.html"], readText))].sort()).toEqual(["bg.png", "kit.css"]);
    expect(reads.sort()).toEqual(["a.html", "b.html", "kit.css"]);
    await loads("s1", ["b.html", "a.html"], readText);
    expect(reads).toHaveLength(3);
  });

  test("sharing another page is walked on the next request", async () => {
    const { readText } = project({ "a.html": '<img src="a.png">', "b.html": '<img src="b.png">' });
    const loads = createSharedPageLoads();

    expect((await loads("s1", ["a.html"], readText)).has("b.png")).toBe(false);
    expect((await loads("s1", ["a.html", "b.html"], readText)).has("b.png")).toBe(true);
  });

  test("a walk past its file budget fails closed for the files it did not reach", async () => {
    const sheets = Array.from({ length: SHARED_PAGES_WALK_MAX_FILES + 10 }, (_, i) => `css/s${i}.css`);
    const files: Record<string, string> = {
      "page.html": sheets.map((sheet) => `<link rel="stylesheet" href="${sheet}">`).join(""),
    };
    for (const [i, sheet] of sheets.entries()) files[sheet] = `body { background: url(../img/${i}.png); }`;
    const { readText, reads } = project(files);

    const loads = await createSharedPageLoads()("s1", ["page.html"], readText);

    expect(reads).toHaveLength(SHARED_PAGES_WALK_MAX_FILES);
    expect(loads.has("img/0.png")).toBe(true);
    expect(loads.has(`img/${SHARED_PAGES_WALK_MAX_FILES + 9}.png`)).toBe(false);
  });
});
