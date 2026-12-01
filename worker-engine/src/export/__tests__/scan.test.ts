/**
 * Tests for scanArtifactsForExport — the kind/entry classifier shared by
 * every renderer.
 *
 * Invariants we lock down:
 *   - Single-page run → `kind: "landing_page"`.
 *   - Multi-page run → `kind: "site"`, one entry per page, `revision_edit_p_*`
 *     shadows `ui_design_p_*` for the same slug.
 *   - Presentation run → `kind: "presentation"`, slide_NN naming, sorted by
 *     index.
 *   - Variation run with no hint → falls back to lowest-numbered variant.
 *   - Variation run WITH selectedPhases hint → only the hinted variant wins.
 *   - Empty / non-existent run → null.
 */

import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { scanArtifactsForExport } from "../scan.ts";

function withTempRoot<T>(body: (root: string) => Promise<T> | T): Promise<T> {
  const root = mkdtempSync(resolve(tmpdir(), "export-scan-test-"));
  return Promise.resolve(body(root)).finally(() => rmSync(root, { recursive: true, force: true }));
}

function writePhase(root: string, phase: string, html: string = "<html></html>"): void {
  const dir = join(root, phase);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.html"), html);
}

describe("scanArtifactsForExport", () => {
  it("returns null for an empty run", async () => {
    await withTempRoot(async (root) => {
      const result = await scanArtifactsForExport(root);
      expect(result).toBeNull();
    });
  });

  it("returns null for a non-existent run", async () => {
    const result = await scanArtifactsForExport(resolve(tmpdir(), "no-such-run-dir-xyz"));
    expect(result).toBeNull();
  });

  it("classifies a single-page run as landing_page", async () => {
    await withTempRoot(async (root) => {
      writePhase(root, "ui_design");

      const result = await scanArtifactsForExport(root);
      expect(result?.kind).toBe("landing_page");
      expect(result?.entries.length).toBe(1);
      expect(result?.entries[0]?.outputName).toBe("index.html");
      expect(result?.entries[0]?.slug).toBe("index");
    });
  });

  it("classifies a multi-page run as site with one entry per page", async () => {
    await withTempRoot(async (root) => {
      writePhase(root, "ui_design_p_index");
      writePhase(root, "ui_design_p_pricing");
      writePhase(root, "ui_design_p_about");

      const result = await scanArtifactsForExport(root);
      expect(result?.kind).toBe("site");
      const names = result?.entries.map((e) => e.outputName).sort();
      expect(names).toEqual(["about.html", "index.html", "pricing.html"]);
    });
  });

  it("revision_edit_p_* shadows ui_design_p_* for the same slug", async () => {
    await withTempRoot(async (root) => {
      writePhase(root, "ui_design_p_pricing", "<html>original</html>");
      writePhase(root, "revision_edit_p_pricing", "<html>revised</html>");

      const result = await scanArtifactsForExport(root);
      expect(result?.kind).toBe("site");
      expect(result?.entries.length).toBe(1);
      const entry = result?.entries[0];
      expect(entry?.slug).toBe("pricing");
      expect(entry?.phaseDir).toBe(join(root, "revision_edit_p_pricing"));
    });
  });

  it("classifies a presentation run with sorted slide entries", async () => {
    await withTempRoot(async (root) => {
      writePhase(root, "ui_design_presentations_p_slide_03");
      writePhase(root, "ui_design_presentations_p_slide_01");
      writePhase(root, "ui_design_presentations_p_slide_02");

      const result = await scanArtifactsForExport(root);
      expect(result?.kind).toBe("presentation");
      const names = result?.entries.map((e) => e.outputName);
      expect(names).toEqual(["slide_01.html", "slide_02.html", "slide_03.html"]);
      const indices = result?.entries.map((e) => e.slideIndex);
      expect(indices).toEqual([1, 2, 3]);
    });
  });

  it("scans presentation phases when the caller passes a nested bundle root", async () => {
    await withTempRoot(async (root) => {
      const bundleRoot = join(root, "decks", "q3-kickoff");
      writePhase(bundleRoot, "ui_design_presentations_p_slide_02");
      writePhase(bundleRoot, "ui_design_presentations_p_slide_01");

      const result = await scanArtifactsForExport(bundleRoot);

      expect(result?.kind).toBe("presentation");
      expect(result?.entries.map((entry) => entry.outputName)).toEqual(["slide_01.html", "slide_02.html"]);
      expect(result?.entries.every((entry) => entry.htmlPath.startsWith(bundleRoot))).toBe(true);
    });
  });

  it("variant run with NO hint falls back to the lowest-numbered variant", async () => {
    await withTempRoot(async (root) => {
      // Mimic what the file system looks like for a legacy landing-page run with
      // variations: all variants generated to disk, but DB knows which one was
      // user-selected. With no hint, scan picks the deterministic lowest one.
      writePhase(root, "ui_design_v0", "<html>v0</html>");
      writePhase(root, "ui_design_v1", "<html>v1</html>");
      writePhase(root, "ui_design_v2", "<html>v2</html>");

      const result = await scanArtifactsForExport(root);
      expect(result?.kind).toBe("landing_page");
      expect(result?.entries[0]?.phaseDir).toBe(join(root, "ui_design_v0"));
    });
  });

  it("variant run WITH a selectedPhases hint exports only the hinted variant", async () => {
    await withTempRoot(async (root) => {
      writePhase(root, "ui_design_v0", "<html>v0</html>");
      writePhase(root, "ui_design_v1", "<html>v1</html>");
      writePhase(root, "ui_design_v2", "<html>v2</html>");

      const result = await scanArtifactsForExport(root, { selectedPhases: ["ui_design_v1"] });
      expect(result?.kind).toBe("landing_page");
      expect(result?.entries[0]?.phaseDir).toBe(join(root, "ui_design_v1"));
    });
  });

  it("hint that references phases NOT on disk is ignored (filesystem fallback)", async () => {
    await withTempRoot(async (root) => {
      writePhase(root, "ui_design");

      // Hint says "use polish" but no polish dir exists — scan must not blow up.
      const result = await scanArtifactsForExport(root, { selectedPhases: ["polish"] });
      // Falls back to filesystem walk → ui_design.
      expect(result?.kind).toBe("landing_page");
      expect(result?.entries[0]?.phaseDir).toBe(join(root, "ui_design"));
    });
  });

  it("multi-page hint excludes pages not in the hint list", async () => {
    await withTempRoot(async (root) => {
      writePhase(root, "ui_design_p_index");
      writePhase(root, "ui_design_p_pricing");
      writePhase(root, "ui_design_p_about");

      // Steps table only has 'completed' rows for index + pricing (e.g. about
      // failed or got skipped). Hint excludes about → it's not in the export.
      const result = await scanArtifactsForExport(root, {
        selectedPhases: ["ui_design_p_index", "ui_design_p_pricing"],
      });
      expect(result?.kind).toBe("site");
      const slugs = result?.entries.map((e) => e.slug).sort();
      expect(slugs).toEqual(["index", "pricing"]);
    });
  });
});
