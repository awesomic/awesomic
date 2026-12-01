import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGalleryPreflight } from "../preflight.ts";
import {
  createRunGalleryPreflightSource,
  GALLERY_MIGRATION_PHASE_PROBE_ORDER,
  resolveGalleryMigrationPhase,
} from "../run-source.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function freshArtifactsDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "gallery-run-source-"));
  roots.push(root);
  return root;
}

describe("resolveGalleryMigrationPhase", () => {
  test("prefers ui_design over design over revision_edit, in that order", async () => {
    const artifactsDir = await freshArtifactsDir();
    for (const phase of ["ui_design", "design", "revision_edit"]) {
      await mkdir(join(artifactsDir, "run-1", phase), { recursive: true });
      await writeFile(join(artifactsDir, "run-1", phase, "index.html"), `<h1>${phase}</h1>`);
    }
    expect(await resolveGalleryMigrationPhase(artifactsDir, "run-1")).toBe("ui_design");
  });

  test("falls back to a later phase when earlier ones are missing", async () => {
    const artifactsDir = await freshArtifactsDir();
    await mkdir(join(artifactsDir, "run-1", "revision_edit"), { recursive: true });
    await writeFile(join(artifactsDir, "run-1", "revision_edit", "index.html"), "<h1>revision</h1>");
    expect(await resolveGalleryMigrationPhase(artifactsDir, "run-1")).toBe("revision_edit");
  });

  test("returns null when no probed phase has an index.html", async () => {
    const artifactsDir = await freshArtifactsDir();
    expect(await resolveGalleryMigrationPhase(artifactsDir, "run-1")).toBeNull();
  });

  test("probe order matches the UI's legacy phase-probing loop exactly", () => {
    expect(GALLERY_MIGRATION_PHASE_PROBE_ORDER).toEqual(["ui_design", "design", "revision_edit"]);
  });
});

describe("createRunGalleryPreflightSource", () => {
  test("reads text, bytes, and existence scoped to the run/phase directory", async () => {
    const artifactsDir = await freshArtifactsDir();
    await mkdir(join(artifactsDir, "run-1", "ui_design", "images"), { recursive: true });
    await writeFile(join(artifactsDir, "run-1", "ui_design", "index.html"), '<img src="images/hero.png">');
    await writeFile(join(artifactsDir, "run-1", "ui_design", "images", "hero.png"), "binary-bytes");

    const source = createRunGalleryPreflightSource(artifactsDir, "run-1", "ui_design");
    expect(await source.readText("index.html")).toBe('<img src="images/hero.png">');
    expect(await source.exists("images/hero.png")).toBe(true);
    expect(await source.readBytes("images/hero.png")).toEqual(new TextEncoder().encode("binary-bytes"));

    expect(await source.readText("ghost.html")).toBeNull();
    expect(await source.exists("ghost.png")).toBe(false);
    expect(await source.readBytes("ghost.png")).toBeNull();
  });

  test("reads only what a share link would make public: the page, its styles, media and scripts", async () => {
    const artifactsDir = await freshArtifactsDir();
    const phaseDir = join(artifactsDir, "run-1", "ui_design");
    await mkdir(join(phaseDir, "models"), { recursive: true });
    await writeFile(join(phaseDir, "index.html"), '<link rel="preload" href="notes.md" as="fetch">');
    await writeFile(join(phaseDir, ".env"), "SECRET=1");
    await writeFile(join(phaseDir, "notes.md"), "internal notes");
    await writeFile(join(phaseDir, "other.html"), "<h1>other</h1>");
    await writeFile(join(phaseDir, "models", "duck.glb"), "glTF");

    const source = createRunGalleryPreflightSource(artifactsDir, "run-1", "ui_design");
    for (const path of [".env", "notes.md", "other.html"]) {
      expect(await source.readText(path)).toBeNull();
      expect(await source.exists(path)).toBe(false);
      expect(await source.readBytes(path)).toBeNull();
    }
    expect(await source.exists("models/duck.glb")).toBe(true);
    expect(await runGalleryPreflight(source, "index.html")).toEqual({
      ok: false,
      rejections: [{ code: "GALLERY_PREFLIGHT_UNSHAREABLE_TYPE", referencedFrom: "index.html", ref: "notes.md" }],
    });
  });

  test("rejects traversal outside the run/phase directory", async () => {
    const artifactsDir = await freshArtifactsDir();
    await mkdir(join(artifactsDir, "run-1", "ui_design"), { recursive: true });
    await writeFile(join(artifactsDir, "run-1", "ui_design", "index.html"), "<h1>hi</h1>");
    await writeFile(join(artifactsDir, "secret.txt"), "top secret");

    const source = createRunGalleryPreflightSource(artifactsDir, "run-1", "ui_design");
    expect(await source.readText("../../secret.txt")).toBeNull();
    expect(await source.exists("../../secret.txt")).toBe(false);
  });

  test("scopes strictly to the given phase — a sibling phase's files are invisible", async () => {
    const artifactsDir = await freshArtifactsDir();
    await mkdir(join(artifactsDir, "run-1", "ui_design"), { recursive: true });
    await mkdir(join(artifactsDir, "run-1", "revision_edit"), { recursive: true });
    await writeFile(join(artifactsDir, "run-1", "revision_edit", "only-here.html"), "<h1>hi</h1>");

    const source = createRunGalleryPreflightSource(artifactsDir, "run-1", "ui_design");
    expect(await source.exists("only-here.html")).toBe(false);
    expect(await source.exists("../revision_edit/only-here.html")).toBe(false);
  });

  test("never follows file or directory symlinks out of the run phase", async () => {
    const artifactsDir = await freshArtifactsDir();
    const phaseDir = join(artifactsDir, "run-1", "ui_design");
    const outsideDir = join(artifactsDir, "outside");
    await mkdir(phaseDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(outsideDir, "secret.txt"), "top secret");
    await symlink(join(outsideDir, "secret.txt"), join(phaseDir, "file-link.txt"));
    await symlink(outsideDir, join(phaseDir, "dir-link"));

    const source = createRunGalleryPreflightSource(artifactsDir, "run-1", "ui_design");
    for (const path of ["file-link.txt", "dir-link/secret.txt"]) {
      expect(await source.readText(path)).toBeNull();
      expect(await source.exists(path)).toBe(false);
      expect(await source.readBytes(path)).toBeNull();
    }
  });
});
