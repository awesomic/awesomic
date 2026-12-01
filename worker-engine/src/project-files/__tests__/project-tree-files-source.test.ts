import { describe, expect, test } from "bun:test";
import { createProjectTreeFilesSource } from "../project-tree-files-source.ts";
import { fakeProjectTreeFiles } from "./fake-project-tree-files.ts";

const PROJECT = "12121212-1212-4212-8212-121212121212";

describe("the project tree as Files holds it", () => {
  test("lists live files by their project path and reads one path's current bytes", async () => {
    const { pool, storage } = fakeProjectTreeFiles(PROJECT, { "a.html": "<h1>a</h1>", "deck/b.css": "b{}" });
    const source = createProjectTreeFilesSource(pool as never, storage, PROJECT);
    expect((await source.list()).map((file) => file.path).sort()).toEqual(["a.html", "deck/b.css"]);
    expect((await source.read("deck/b.css", 1024))?.toString()).toBe("b{}");
    expect(await source.read("missing.html", 1024)).toBeNull();
  });

  test("one file whose name no project path can carry leaves the rest of the listing intact", async () => {
    // Production 2026-10-19: `invalid\path.txt` failed every artifact discovery of its chat.
    const { pool, storage } = fakeProjectTreeFiles(PROJECT, { "invalid\\path.txt": "x", "a.html": "<h1>a</h1>" });
    const source = createProjectTreeFilesSource(pool as never, storage, PROJECT);
    expect((await source.list()).map((file) => file.path)).toEqual(["a.html"]);
  });

  test("a file over the read limit reads as absent", async () => {
    const { pool, storage } = fakeProjectTreeFiles(PROJECT, { "big.html": "x".repeat(64) });
    expect(await createProjectTreeFilesSource(pool as never, storage, PROJECT).read("big.html", 10)).toBeNull();
  });
});
