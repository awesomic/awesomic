import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { materializeSlideSpecsAsHtml } from "../materialize-slide-html.ts";

let runDir: string;

beforeEach(async () => {
  runDir = await mkdtemp(join(tmpdir(), "materialize-"));
});

afterEach(async () => {
  await rm(runDir, { recursive: true, force: true });
});

async function makeSpec(phase: string, spec: unknown): Promise<void> {
  const phaseDir = join(runDir, phase);
  await mkdir(phaseDir, { recursive: true });
  await writeFile(join(phaseDir, "slide.json"), JSON.stringify(spec));
}

describe("materializeSlideSpecsAsHtml", () => {
  test("empty run dir → 0 written, 0 skipped", async () => {
    const r = await materializeSlideSpecsAsHtml(runDir);
    expect(r).toEqual({ written: 0, skipped: 0 });
  });

  test("writes index.html for each slide.json that lacks one", async () => {
    await makeSpec("ui_design_presentations_p_slide_01", { width: 1920, height: 1080, elements: [] });
    await makeSpec("ui_design_presentations_p_slide_02", { width: 1920, height: 1080, elements: [] });
    const r = await materializeSlideSpecsAsHtml(runDir);
    expect(r.written).toBe(2);
    const html1 = await readFile(join(runDir, "ui_design_presentations_p_slide_01", "index.html"), "utf8");
    expect(html1).toContain("<!DOCTYPE html>");
  });

  test("skips slides that already have an index.html", async () => {
    await makeSpec("ui_design_presentations_p_slide_01", { width: 1920, height: 1080, elements: [] });
    await writeFile(join(runDir, "ui_design_presentations_p_slide_01", "index.html"), "<html>existing</html>");
    const r = await materializeSlideSpecsAsHtml(runDir);
    expect(r.written).toBe(0);
    expect(r.skipped).toBe(1);
    const html = await readFile(join(runDir, "ui_design_presentations_p_slide_01", "index.html"), "utf8");
    expect(html).toBe("<html>existing</html>");
  });

  test("idempotent — second call skips everything", async () => {
    await makeSpec("ui_design_presentations_p_slide_01", { width: 1920, height: 1080, elements: [] });
    const r1 = await materializeSlideSpecsAsHtml(runDir);
    expect(r1.written).toBe(1);
    const r2 = await materializeSlideSpecsAsHtml(runDir);
    expect(r2.written).toBe(0);
    expect(r2.skipped).toBe(1);
  });

  test("ignores non-slide phase dirs", async () => {
    await mkdir(join(runDir, "research"), { recursive: true });
    await writeFile(join(runDir, "research", "slide.json"), "{}");
    const r = await materializeSlideSpecsAsHtml(runDir);
    expect(r.written).toBe(0);
  });

  test("bad JSON skipped without throwing", async () => {
    const phaseDir = join(runDir, "ui_design_presentations_p_slide_01");
    await mkdir(phaseDir, { recursive: true });
    await writeFile(join(phaseDir, "slide.json"), "{ not json");
    const r = await materializeSlideSpecsAsHtml(runDir);
    expect(r.written).toBe(0);
    expect(r.skipped).toBe(1);
  });

  test("respects selectedPhases — out-of-list phases skipped", async () => {
    await makeSpec("ui_design_presentations_p_slide_01", { width: 1920, height: 1080, elements: [] });
    await makeSpec("ui_design_presentations_p_slide_02", { width: 1920, height: 1080, elements: [] });
    const r = await materializeSlideSpecsAsHtml(runDir, ["ui_design_presentations_p_slide_01"]);
    expect(r.written).toBe(1);
  });
});
