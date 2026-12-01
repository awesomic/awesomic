import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const SKILL_PATH = join(process.cwd(), "src", "agent", "capabilities", "skills", "artifact-planning", "SKILL.md");

describe("artifact-planning output contract", () => {
  test("keeps conversational writing in chat unless persistence is explicit", async () => {
    const skill = await readFile(SKILL_PATH, "utf-8");

    expect(skill).toContain("Prompt, copy, rewrite, summary, and chat-only research");
    expect(skill).toContain("return the usable result in chat");
    expect(skill).toContain("explicitly asks for a file, artifact, or project change");
    expect(skill).toContain("Do not create `report.md`");
  });

  test("permits named handoff files only for an explicit downstream artifact handoff", async () => {
    const skill = await readFile(SKILL_PATH, "utf-8");

    expect(skill).toContain("explicit artifact handoff");
    expect(skill).toContain("`research-brief.md`");
    expect(skill).toContain("`content-strategy.md`");
    expect(skill).toContain("must not create those handoff files");
  });

  test("requires preview-bound raster assets to be optimized before embedding", async () => {
    const skill = await readFile(SKILL_PATH, "utf-8");
    const previewAssetSource = await readFile(
      join(process.cwd(), "..", "ui", "src", "lib", "agent-preview-resource-policy.ts"),
      "utf-8",
    );
    const inlineBudget = previewAssetSource.match(/PREVIEW_ASSET_MAX_INLINE_BYTES = ([\d_]+);/)?.[1];

    expect(skill).toContain("## Preview-ready raster contract");
    expect(inlineBudget).toBeDefined();
    expect(skill).toContain(`${Number(inlineBudget?.replaceAll("_", "")).toLocaleString("en-US")} bytes`);
    expect(skill).toContain("1920 px");
    expect(skill).toContain("inspect `size_bytes`");
    expect(skill).toContain("preserve the original");
    expect(skill).toContain("optimized derivative");
    expect(skill).toContain("Do not embed the oversized original");
  });
});
