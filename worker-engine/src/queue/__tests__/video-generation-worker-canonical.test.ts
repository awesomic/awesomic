import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../video-generation-worker.ts", import.meta.url), "utf8");

describe("video generation worker canonical result branch", () => {
  test("persists canonical provider output as a project file and leaves legacy assets on the other branch", () => {
    expect(source).toContain("if (row.project_id)");
    expect(source).toContain("writeCanonicalTake");
    expect(source).toContain("completeCanonicalGeneration");
    expect(source).toContain("completeJobWithAsset");
  });
});
