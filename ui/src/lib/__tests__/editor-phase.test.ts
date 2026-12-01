import { describe, expect, it } from "bun:test";
import type { ManifestPage, SiteManifest } from "../artifact-manifest-types";
import { deriveEditorPhase } from "../editor-phase";

function makeManifest(pages: ManifestPage[], runId = "run-123"): SiteManifest {
  return { runId, phase: "ui_design", pages };
}

describe("deriveEditorPhase", () => {
  describe("falsy manifest / slug inputs fall back cleanly", () => {
    it("returns fallback with no read-only when manifest is null", () => {
      expect(deriveEditorPhase(null, "about", "ui_design")).toEqual({
        phase: "ui_design",
        readOnlyReason: null,
      });
    });

    it("returns fallback with no read-only when manifest is undefined", () => {
      expect(deriveEditorPhase(undefined, "about", "ui_design")).toEqual({
        phase: "ui_design",
        readOnlyReason: null,
      });
    });

    it("returns fallback when manifest has an empty pages array", () => {
      const manifest = makeManifest([]);
      expect(deriveEditorPhase(manifest, "about", "ui_design")).toEqual({
        phase: "ui_design",
        readOnlyReason: null,
      });
    });

    it("returns fallback when selectedSlug is null", () => {
      const manifest = makeManifest([{ slug: "index", title: "Home", path: "ui_design/index.html", status: "ready" }]);
      expect(deriveEditorPhase(manifest, null, "ui_design")).toEqual({
        phase: "ui_design",
        readOnlyReason: null,
      });
    });

    it("returns fallback when selectedSlug is undefined", () => {
      const manifest = makeManifest([{ slug: "index", title: "Home", path: "ui_design/index.html", status: "ready" }]);
      expect(deriveEditorPhase(manifest, undefined, "ui_design")).toEqual({
        phase: "ui_design",
        readOnlyReason: null,
      });
    });
  });

  describe("slug does not match any page (canvas/manifest race)", () => {
    it("returns fallback with no read-only — NOT read-only, per task #4 spec", () => {
      const manifest = makeManifest([
        { slug: "index", title: "Home", path: "ui_design/index.html", status: "ready" },
        { slug: "about", title: "About", path: "ui_design_p_about/index.html", status: "ready" },
      ]);
      expect(deriveEditorPhase(manifest, "contact", "ui_design")).toEqual({
        phase: "ui_design",
        readOnlyReason: null,
      });
    });
  });

  describe("local path → derive phase from first segment", () => {
    it("extracts ui_design_p_about from 'ui_design_p_about/index.html'", () => {
      const manifest = makeManifest([
        { slug: "index", title: "Home", path: "ui_design/index.html", status: "ready" },
        {
          slug: "about",
          title: "About",
          path: "ui_design_p_about/index.html",
          status: "ready",
        },
      ]);
      expect(deriveEditorPhase(manifest, "about", "ui_design")).toEqual({
        phase: "ui_design_p_about",
        readOnlyReason: null,
      });
    });

    it("extracts ui_design for the root index page", () => {
      const manifest = makeManifest([{ slug: "index", title: "Home", path: "ui_design/index.html", status: "ready" }]);
      expect(deriveEditorPhase(manifest, "index", "polish")).toEqual({
        phase: "ui_design",
        readOnlyReason: null,
      });
    });
  });

  describe("absolute URL path (inherited from parent run)", () => {
    it("returns fallback + inherited_page read-only reason", () => {
      const manifest = makeManifest([
        { slug: "index", title: "Home", path: "ui_design/index.html", status: "ready" },
        {
          slug: "pricing",
          title: "Pricing",
          path: "/api/artifacts/parent-run-id/ui_design_p_pricing/index.html",
          status: "ready",
        },
      ]);
      expect(deriveEditorPhase(manifest, "pricing", "ui_design")).toEqual({
        phase: "ui_design",
        readOnlyReason: "inherited_page",
      });
    });

    it("inherited flag wins even when fallbackPhase differs", () => {
      const manifest = makeManifest([
        {
          slug: "about",
          title: "About",
          path: "/api/artifacts/some-parent/ui_design_p_about/index.html",
          status: "ready",
        },
      ]);
      expect(deriveEditorPhase(manifest, "about", "polish")).toEqual({
        phase: "polish",
        readOnlyReason: "inherited_page",
      });
    });
  });

  describe("missing page status", () => {
    it("returns derived phase + missing_page read-only reason", () => {
      const manifest = makeManifest([
        {
          slug: "about",
          title: "About",
          path: "ui_design_p_about/index.html",
          status: "missing",
        },
      ]);
      expect(deriveEditorPhase(manifest, "about", "ui_design")).toEqual({
        phase: "ui_design_p_about",
        readOnlyReason: "missing_page",
      });
    });

    it("uses derived phase (not fallback) for missing pages", () => {
      const manifest = makeManifest([
        {
          slug: "contact",
          title: "Contact",
          path: "ui_design_p_contact/index.html",
          status: "missing",
        },
      ]);
      const result = deriveEditorPhase(manifest, "contact", "completely_different_fallback");
      expect(result.phase).toBe("ui_design_p_contact");
      expect(result.readOnlyReason).toBe("missing_page");
    });
  });
});
