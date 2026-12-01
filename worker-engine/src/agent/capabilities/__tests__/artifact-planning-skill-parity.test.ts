import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ArtifactPreviewKind, discoverArtifacts } from "../../artifact-discovery.ts";

const WORKER_ROOT = join(import.meta.dir, "..", "..", "..", "..");
const SKILL_COPY_PATHS = [
  "src/agent/capabilities/skills/artifact-planning/SKILL.md",
  ".claude/skills/artifact-planning/SKILL.md",
  ".codex/skills/artifact-planning/SKILL.md",
  ".opencode/skills/artifact-planning/SKILL.md",
] as const;
const SUPPORTED_MANIFEST_KINDS = new Set<ArtifactPreviewKind | "download">([
  "single",
  "page",
  "slide",
  "html",
  "download",
]);

function readWorkerFile(relativePath: string): string {
  return readFileSync(join(WORKER_ROOT, relativePath), "utf-8");
}

function jsonExamples(markdown: string): Record<string, unknown>[] {
  return [...markdown.matchAll(/```json\n([\s\S]*?)\n```/g)].map((match) => JSON.parse(match[1] as string));
}

describe("artifact-planning skill parity", () => {
  test("all four provider copies are byte-identical", () => {
    const [canonical, ...others] = SKILL_COPY_PATHS.map(readWorkerFile);

    for (const [index, copy] of others.entries()) {
      expect(`${SKILL_COPY_PATHS[index + 1]}:\n${copy}`).toBe(`${SKILL_COPY_PATHS[index + 1]}:\n${canonical}`);
    }
  });

  test("manifest examples use bundle-relative paths and parser-supported kinds", async () => {
    const skill = readWorkerFile(SKILL_COPY_PATHS[0]);
    expect(skill).toContain("bundle folder root");
    expect(skill).toContain("bundle-relative");

    const examples = jsonExamples(skill);
    expect(examples.length).toBeGreaterThan(0);
    for (const example of examples) {
      const hints = [
        ...(Array.isArray(example.previews) ? example.previews : []),
        ...(Array.isArray(example.downloads) ? example.downloads : []),
        ...(Array.isArray(example.items) ? example.items : []),
      ] as Record<string, unknown>[];
      const paths = [example.preferredPath, ...hints.map((hint) => hint.path)].filter(
        (path): path is string => typeof path === "string",
      );
      for (const path of paths) {
        expect(path.startsWith("/")).toBe(false);
        expect(path.split("/")).not.toContain("..");
      }
      for (const hint of hints) {
        expect(typeof hint.path).toBe("string");
        if (hint.kind !== undefined) expect(SUPPORTED_MANIFEST_KINDS.has(hint.kind as never)).toBe(true);
      }
    }

    expect(skill).not.toContain('"kind": "markdown"');

    const generalExample = examples[0] as {
      preferredPath: string;
      previews: { path: string }[];
      downloads: { path: string }[];
    };
    const cwd = mkdtempSync(join(tmpdir(), "artifact-planning-skill-"));
    try {
      writeFileSync(join(cwd, "index.html"), "<!doctype html><title>App</title>");
      writeFileSync(join(cwd, "report.md"), "# Report");
      writeFileSync(join(cwd, "somic-artifacts.json"), JSON.stringify(generalExample));

      const discovered = await discoverArtifacts(cwd);
      expect(discovered.previews.map((preview) => preview.path)).toEqual(["index.html"]);
      expect(discovered.downloads.map((download) => download.path)).toEqual(["report.md"]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
