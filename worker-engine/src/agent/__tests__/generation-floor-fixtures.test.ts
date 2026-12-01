import { describe, expect, test } from "bun:test";
import { cp, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateImageOutputDirectory } from "../../tools/imagegen/output-directory.ts";
import { type QualityScore, scoreHtml } from "../../tools/quality-scorer.ts";
import { validatePresentationDeckContract } from "../presentation-deck-contract.ts";

const FIXTURE_ROOT = join(import.meta.dir, "fixtures", "generation-floor");

type FixtureKind = "landing_page" | "presentation_deck" | "image_generation" | "image_output_directory";

interface FixtureCase {
  kind: FixtureKind;
  output_dir?: string;
  output_path?: string;
  expected_slide_count?: number;
  image_budgets?: Record<number, number>;
  required_image_refs?: Record<number, number>;
}

describe("generation-floor fixtures", () => {
  test.serial(
    "known-good landing page, presentation deck, and image-generation artifacts meet their existing floors",
    async () => {
      const knownGood = await fixtureDirectories("known-good");
      expect(knownGood).toEqual(["image-generation", "landing-page", "presentation-deck"]);

      for (const name of knownGood) {
        const fixtureDir = join(FIXTURE_ROOT, "known-good", name);
        const fixture = await readFixtureCase(fixtureDir);
        await expectFixtureToPass(fixture, fixtureDir, name);
      }
    },
  );

  test.serial("every append-only known-bad canary fails its relevant existing validator", async () => {
    const canaries = await fixtureDirectories("known-bad");
    expect(canaries.length).toBeGreaterThan(0);

    for (const name of canaries) {
      const fixtureDir = join(FIXTURE_ROOT, "known-bad", name);
      const fixture = await readFixtureCase(fixtureDir);
      await expectFixtureToFail(fixture, fixtureDir, name);
    }
  });

  test.serial(
    "a narrow landing revision retains the accepted floor and leaves unrelated sections byte-stable",
    async () => {
      const fixtureDir = join(FIXTURE_ROOT, "known-good", "landing-page");
      const workspace = await mkdtemp(join(tmpdir(), "generation-floor-revision-"));
      const originalArtifactsDir = process.env.ARTIFACTS_DIR;
      const originalTaskCwd = process.env.SOMIC_TASK_CWD;
      try {
        await cp(fixtureDir, workspace, { recursive: true });
        process.env.ARTIFACTS_DIR = workspace;
        process.env.SOMIC_TASK_CWD = workspace;
        const path = join(workspace, "index.html");
        const before = await readFile(path, "utf-8");
        const untouchedBefore = sections(before, ["features", "proof"]);

        const revised = before.replace("$49 per workspace", "$59 per workspace");
        expect(revised).not.toBe(before);
        await writeFile(path, revised, "utf-8");

        expect(sections(revised, ["features", "proof"])).toEqual(untouchedBefore);
        expect(landingFloorPasses(await scoreHtml("index.html"))).toBe(true);
      } finally {
        if (originalArtifactsDir === undefined) delete process.env.ARTIFACTS_DIR;
        else process.env.ARTIFACTS_DIR = originalArtifactsDir;
        if (originalTaskCwd === undefined) delete process.env.SOMIC_TASK_CWD;
        else process.env.SOMIC_TASK_CWD = originalTaskCwd;
        await rm(workspace, { recursive: true, force: true });
      }
    },
  );
});

async function expectFixtureToPass(fixture: FixtureCase, fixtureDir: string, name: string): Promise<void> {
  if (fixture.kind === "landing_page") {
    await withArtifactsDir(fixtureDir, async () => {
      expect(landingFloorPasses(await scoreHtml(join(fixtureDir, "index.html"))), name).toBe(true);
    });
    return;
  }
  if (fixture.kind === "presentation_deck") {
    const result = await validatePresentationDeckContract({
      rootDir: fixtureDir,
      expectedSlideCount: fixture.expected_slide_count,
      imageBudgets: fixture.image_budgets,
      requiredImageRefs: fixture.required_image_refs,
    });
    expect(result.ok, name).toBe(true);
    return;
  }
  if (fixture.kind === "image_generation") {
    expect((await imageGenerationFloor(fixtureDir, requiredOutputPath(fixture, name))).status, name).toBe("passed");
    return;
  }
  expect(() => validateImageOutputDirectory(requiredOutputDir(fixture, name)), name).not.toThrow();
}

async function expectFixtureToFail(fixture: FixtureCase, fixtureDir: string, name: string): Promise<void> {
  if (fixture.kind === "landing_page") {
    await withArtifactsDir(fixtureDir, async () => {
      expect(landingFloorPasses(await scoreHtml(join(fixtureDir, "index.html"))), name).toBe(false);
    });
    return;
  }
  if (fixture.kind === "presentation_deck") {
    const result = await validatePresentationDeckContract({
      rootDir: fixtureDir,
      expectedSlideCount: fixture.expected_slide_count,
      imageBudgets: fixture.image_budgets,
      requiredImageRefs: fixture.required_image_refs,
    });
    expect(result.ok, name).toBe(false);
    return;
  }
  if (fixture.kind === "image_generation") {
    expect((await imageGenerationFloor(fixtureDir, requiredOutputPath(fixture, name))).status, name).toBe("needs_work");
    return;
  }
  expect(() => validateImageOutputDirectory(requiredOutputDir(fixture, name)), name).toThrow();
}

async function imageGenerationFloor(fixtureDir: string, outputPath: string) {
  const output = await stat(join(fixtureDir, outputPath)).catch(() => null);
  return { status: output?.isFile() && output.size > 0 ? "passed" : "needs_work" } as const;
}

function landingFloorPasses(score: QualityScore): boolean {
  return (
    score.html_valid &&
    score.overall >= 50 &&
    score.has_responsive_meta &&
    score.image_count >= 3 &&
    score.section_count >= 4 &&
    score.broken_image_srcs.length === 0 &&
    score.placeholder_image_srcs.length === 0
  );
}

async function fixtureDirectories(kind: "known-good" | "known-bad"): Promise<string[]> {
  const entries = await readdir(join(FIXTURE_ROOT, kind), { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

async function readFixtureCase(fixtureDir: string): Promise<FixtureCase> {
  const value: unknown = JSON.parse(await readFile(join(fixtureDir, "fixture.json"), "utf-8"));
  if (!value || typeof value !== "object") throw new Error(`Invalid fixture metadata: ${fixtureDir}`);
  const fixture = value as FixtureCase;
  if (!["landing_page", "presentation_deck", "image_generation", "image_output_directory"].includes(fixture.kind)) {
    throw new Error(`Unknown fixture kind: ${fixtureDir}`);
  }
  return fixture;
}

function requiredOutputPath(fixture: FixtureCase, name: string): string {
  if (!fixture.output_path) throw new Error(`Image-generation fixture ${name} has no output_path.`);
  return fixture.output_path;
}

function requiredOutputDir(fixture: FixtureCase, name: string): string {
  if (!fixture.output_dir) throw new Error(`Image-generation fixture ${name} has no output_dir.`);
  return fixture.output_dir;
}

async function withArtifactsDir<T>(artifactsDir: string, run: () => Promise<T>): Promise<T> {
  const originalArtifactsDir = process.env.ARTIFACTS_DIR;
  const originalTaskCwd = process.env.SOMIC_TASK_CWD;
  process.env.ARTIFACTS_DIR = artifactsDir;
  process.env.SOMIC_TASK_CWD = artifactsDir;
  try {
    return await run();
  } finally {
    if (originalArtifactsDir === undefined) delete process.env.ARTIFACTS_DIR;
    else process.env.ARTIFACTS_DIR = originalArtifactsDir;
    if (originalTaskCwd === undefined) delete process.env.SOMIC_TASK_CWD;
    else process.env.SOMIC_TASK_CWD = originalTaskCwd;
  }
}

function sections(html: string, ids: readonly string[]): Record<string, string> {
  return Object.fromEntries(
    ids.map((id) => {
      const match = html.match(new RegExp(`<section id="${id}">[\\s\\S]*?</section>`));
      if (!match) throw new Error(`Fixture lacks #${id} section.`);
      return [id, match[0]];
    }),
  );
}
