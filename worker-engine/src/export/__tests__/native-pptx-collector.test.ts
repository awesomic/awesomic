import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectNativeSlideSpecs, hasNativeSlideSpecs } from "../native-pptx-collector.ts";

let runDir: string;

async function writeSlide(phase: string, spec: unknown): Promise<void> {
  const phaseDir = join(runDir, phase);
  await mkdir(phaseDir, { recursive: true });
  await writeFile(join(phaseDir, "slide.json"), JSON.stringify(spec));
}

beforeEach(async () => {
  runDir = await Bun.write(join(tmpdir(), `native-pptx-collector-${crypto.randomUUID()}/.keep`), "").then((_) =>
    join(tmpdir(), `native-pptx-collector-${crypto.randomUUID()}`),
  );
  await mkdir(runDir, { recursive: true });
});

afterEach(async () => {
  await rm(runDir, { recursive: true, force: true });
});

describe("hasNativeSlideSpecs", () => {
  test("returns false on empty run dir", async () => {
    expect(await hasNativeSlideSpecs(runDir)).toBe(false);
  });

  test("returns false when phase has only HTML, no slide.json", async () => {
    await mkdir(join(runDir, "ui_design_presentations_p_slide_01"), { recursive: true });
    await writeFile(join(runDir, "ui_design_presentations_p_slide_01", "index.html"), "<html></html>");
    expect(await hasNativeSlideSpecs(runDir)).toBe(false);
  });

  test("returns true when at least one phase has slide.json", async () => {
    await writeSlide("ui_design_presentations_p_slide_01", { width: 1920, height: 1080, elements: [] });
    expect(await hasNativeSlideSpecs(runDir)).toBe(true);
  });

  test("respects selectedPhases hint", async () => {
    await writeSlide("ui_design_presentations_p_slide_01", { width: 1920, height: 1080, elements: [] });
    expect(await hasNativeSlideSpecs(runDir, ["ui_design_presentations_p_slide_99"])).toBe(false);
    expect(await hasNativeSlideSpecs(runDir, ["ui_design_presentations_p_slide_01"])).toBe(true);
  });
});

describe("collectNativeSlideSpecs", () => {
  test("throws when no slide.json files exist", async () => {
    expect(collectNativeSlideSpecs(runDir)).rejects.toThrow(/no slide\.json files found/);
  });

  test("returns specs ordered by slide index", async () => {
    await writeSlide("ui_design_presentations_p_slide_03", {
      width: 1920,
      height: 1080,
      elements: [{ type: "text", x: 0, y: 0, content: "third" }],
    });
    await writeSlide("ui_design_presentations_p_slide_01", {
      width: 1920,
      height: 1080,
      elements: [{ type: "text", x: 0, y: 0, content: "first" }],
    });
    await writeSlide("ui_design_presentations_p_slide_02", {
      width: 1920,
      height: 1080,
      elements: [{ type: "text", x: 0, y: 0, content: "second" }],
    });

    const slides = await collectNativeSlideSpecs(runDir);
    expect(slides).toHaveLength(3);
    expect((slides[0]!.spec.elements[0] as { content: string }).content).toBe("first");
    expect((slides[1]!.spec.elements[0] as { content: string }).content).toBe("second");
    expect((slides[2]!.spec.elements[0] as { content: string }).content).toBe("third");
    expect(slides[0]!.phase).toBe("ui_design_presentations_p_slide_01");
    expect(slides[1]!.phase).toBe("ui_design_presentations_p_slide_02");
    expect(slides[2]!.phase).toBe("ui_design_presentations_p_slide_03");
  });

  test("preserves backgroundColor", async () => {
    await writeSlide("ui_design_presentations_p_slide_01", {
      width: 1920,
      height: 1080,
      backgroundColor: "#0B0F19",
      elements: [],
    });
    const slides = await collectNativeSlideSpecs(runDir);
    expect(slides[0]!.spec.backgroundColor).toBe("#0B0F19");
  });

  test("falls back to default canvas size when omitted", async () => {
    await writeSlide("ui_design_presentations_p_slide_01", {
      elements: [],
    });
    const slides = await collectNativeSlideSpecs(runDir);
    expect(slides[0]!.spec.width).toBe(1920);
    expect(slides[0]!.spec.height).toBe(1080);
  });

  test("filters out non-object elements", async () => {
    await writeSlide("ui_design_presentations_p_slide_01", {
      width: 1920,
      height: 1080,
      elements: [{ type: "text", x: 0, y: 0, content: "ok" }, null, "bad", 42],
    });
    const slides = await collectNativeSlideSpecs(runDir);
    expect(slides[0]!.spec.elements).toHaveLength(1);
  });

  test("throws on invalid JSON", async () => {
    const phaseDir = join(runDir, "ui_design_presentations_p_slide_01");
    await mkdir(phaseDir, { recursive: true });
    await writeFile(join(phaseDir, "slide.json"), "{ not json");
    expect(collectNativeSlideSpecs(runDir)).rejects.toThrow(/invalid JSON/);
  });

  test("throws on non-object root", async () => {
    const phaseDir = join(runDir, "ui_design_presentations_p_slide_01");
    await mkdir(phaseDir, { recursive: true });
    await writeFile(join(phaseDir, "slide.json"), "[1,2,3]");
    expect(collectNativeSlideSpecs(runDir)).rejects.toThrow(/must be an object/);
  });

  test("respects selectedPhases — excludes filtered phases", async () => {
    await writeSlide("ui_design_presentations_p_slide_01", { width: 1920, height: 1080, elements: [] });
    await writeSlide("ui_design_presentations_p_slide_02", { width: 1920, height: 1080, elements: [] });
    const specs = await collectNativeSlideSpecs(runDir, ["ui_design_presentations_p_slide_01"]);
    expect(specs).toHaveLength(1);
  });
});
