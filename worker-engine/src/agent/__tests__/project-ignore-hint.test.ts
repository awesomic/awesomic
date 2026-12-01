import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findGeneratedFolders, findIgnoreHints } from "../project-ignore-hint.ts";

async function project(folders: string[], config?: unknown): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "somic-ignore-hint-"));
  for (const folder of folders) await mkdir(join(root, folder), { recursive: true });
  if (config !== undefined) await writeFile(join(root, "somic.runtime.json"), JSON.stringify(config), "utf8");
  return root;
}

describe("findGeneratedFolders", () => {
  test("lists the generated folders the project has, at any depth, in a stable order", async () => {
    const root = await project([
      "apps/web/.next/cache",
      "node_modules/react",
      "api/__pycache__",
      "api/.venv/lib",
      ".git/objects",
      "src/components",
    ]);

    expect(await findGeneratedFolders(root)).toEqual(["node_modules", ".next", ".venv", "__pycache__", ".git"]);
  });

  test("never suggests publish output or ordinary folders", async () => {
    const root = await project(["dist/assets", "build", "out", "src"]);

    expect(await findGeneratedFolders(root)).toEqual([]);
  });

  test("skips what the user already ignores", async () => {
    const root = await project(["node_modules/react", ".cache/x", "vendor/.next"], {
      ignore: ["node_modules/", "vendor"],
    });

    expect(await findGeneratedFolders(root)).toEqual([".cache"]);
  });

  test("a missing project reads as nothing found", async () => {
    expect(await findGeneratedFolders(join(tmpdir(), "somic-ignore-hint-missing"))).toEqual([]);
  });
});

describe("findIgnoreHints", () => {
  test("names the hint entries the given files fall under, from the same list as the folder scan", () => {
    expect(findIgnoreHints(["src/app.ts", "data/app.db-wal", ".git/HEAD", "web/node_modules/react/index.js"])).toEqual([
      "node_modules/",
      ".git/",
      "*-wal",
    ]);
    expect(findIgnoreHints(["src/app.ts", "dist/index.html"])).toEqual([]);
  });

  test("a generated folder that holds only empty folders is named from the folders the listing met", () => {
    expect(findIgnoreHints(["src/app.ts"], ["src", "node_modules", "node_modules/a/b"])).toEqual(["node_modules/"]);
  });
});
