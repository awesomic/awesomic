import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mirrorMovesInWorkspace, workspaceMoveMirrorItemsFromResult } from "../workspace-move-mirror.ts";

async function makeWorkspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), "workspace-move-mirror-"));
}

describe("mirrorMovesInWorkspace", () => {
  test("renames a file into a new directory", async () => {
    const root = await makeWorkspace();
    await mkdir(join(root, "slides"), { recursive: true });
    await writeFile(join(root, "slides/slide-01.html"), "<h1>1</h1>", "utf-8");

    const outcomes = await mirrorMovesInWorkspace(root, [
      { fromPath: "slides/slide-01.html", toPath: "archive/slides/slide-01.html" },
    ]);

    expect(outcomes).toEqual([
      { fromPath: "slides/slide-01.html", toPath: "archive/slides/slide-01.html", status: "moved" },
    ]);
    expect(existsSync(join(root, "slides/slide-01.html"))).toBe(false);
    expect(existsSync(join(root, "archive/slides/slide-01.html"))).toBe(true);
  });

  test("renames a whole directory with its contents", async () => {
    const root = await makeWorkspace();
    await mkdir(join(root, "slides/nested"), { recursive: true });
    await writeFile(join(root, "slides/nested/deep.html"), "<h1>d</h1>", "utf-8");

    const outcomes = await mirrorMovesInWorkspace(root, [{ fromPath: "slides", toPath: "archive/slides" }]);

    expect(outcomes[0]?.status).toBe("moved");
    expect(existsSync(join(root, "slides"))).toBe(false);
    expect(existsSync(join(root, "archive/slides/nested/deep.html"))).toBe(true);
  });

  test("skips a missing source and an existing destination without failing the batch", async () => {
    const root = await makeWorkspace();
    await writeFile(join(root, "a.txt"), "a", "utf-8");
    await writeFile(join(root, "b.txt"), "b", "utf-8");

    const outcomes = await mirrorMovesInWorkspace(root, [
      { fromPath: "ghost.txt", toPath: "moved/ghost.txt" },
      { fromPath: "a.txt", toPath: "b.txt" },
      { fromPath: "b.txt", toPath: "moved/b.txt" },
    ]);

    expect(outcomes.map((o) => o.status)).toEqual(["skipped", "skipped", "moved"]);
    expect(outcomes[0]?.reason).toBe("missing_source");
    expect(outcomes[1]?.reason).toBe("destination_exists");
    expect(existsSync(join(root, "a.txt"))).toBe(true);
    expect(existsSync(join(root, "moved/b.txt"))).toBe(true);
  });

  test("refuses traversal, absolute, and hidden paths", async () => {
    const root = await makeWorkspace();
    await writeFile(join(root, "a.txt"), "a", "utf-8");

    const outcomes = await mirrorMovesInWorkspace(root, [
      { fromPath: "../a.txt", toPath: "b.txt" },
      { fromPath: "a.txt", toPath: "../../escape.txt" },
      { fromPath: "a.txt", toPath: ".hidden/a.txt" },
    ]);

    expect(outcomes.every((o) => o.status === "skipped" && o.reason === "unsafe_path")).toBe(true);
    expect(existsSync(join(root, "a.txt"))).toBe(true);
  });
});

describe("workspaceMoveMirrorItemsFromResult", () => {
  test("parses movedPaths and drops malformed entries", () => {
    expect(
      workspaceMoveMirrorItemsFromResult({
        moved: ["x"],
        movedPaths: [{ fileId: "x", fromPath: "a.txt", toPath: "b/a.txt" }, { fromPath: 1, toPath: "nope" }, "junk"],
      }),
    ).toEqual([{ fromPath: "a.txt", toPath: "b/a.txt", fileId: "x" }]);
    expect(workspaceMoveMirrorItemsFromResult(null)).toEqual([]);
    expect(workspaceMoveMirrorItemsFromResult({ movedPaths: "nope" })).toEqual([]);
  });
});
