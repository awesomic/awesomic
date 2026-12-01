/**
 * Tests for the template store module.
 */

import { describe, expect, test } from "bun:test";
import { getTemplate, getTemplateCount, listTemplates, searchTemplates } from "../templates/template-store.ts";

describe("template-store", () => {
  describe("listTemplates", () => {
    test("returns all available templates", () => {
      const templates = listTemplates();
      expect(templates.length).toBeGreaterThanOrEqual(5);
    });

    test("returns summaries without HTML", () => {
      const templates = listTemplates();
      for (const t of templates) {
        expect(t.id).toBeDefined();
        expect(t.name).toBeDefined();
        expect(t.category).toBeDefined();
        expect(t.description).toBeDefined();
        expect(t.tags).toBeDefined();
        expect(Array.isArray(t.tags)).toBe(true);
        // Summaries should NOT include html
        expect((t as unknown as Record<string, unknown>).html).toBeUndefined();
      }
    });

    test("includes expected template categories", () => {
      const templates = listTemplates();
      const categories = templates.map((t) => t.category);
      expect(categories).toContain("hero");
      expect(categories).toContain("features");
      expect(categories).toContain("testimonials");
      expect(categories).toContain("cta");
      expect(categories).toContain("footer");
    });
  });

  describe("getTemplate", () => {
    test("returns full template by ID", () => {
      const template = getTemplate("hero-001");
      expect(template).not.toBeNull();
      expect(template?.id).toBe("hero-001");
      expect(template?.name).toBe("Hero Section");
      expect(template?.html).toBeDefined();
      expect(template?.html.length).toBeGreaterThan(0);
      expect(template?.html).toContain("section");
    });

    test("returns null for unknown ID", () => {
      const template = getTemplate("nonexistent-999");
      expect(template).toBeNull();
    });

    test("hero template contains Tailwind classes", () => {
      const template = getTemplate("hero-001");
      expect(template).not.toBeNull();
      expect(template?.html).toContain("bg-gradient");
      expect(template?.html).toContain("text-white");
    });

    test("features template has grid layout", () => {
      const template = getTemplate("features-001");
      expect(template).not.toBeNull();
      expect(template?.html).toContain("grid");
      expect(template?.html).toContain("grid-cols");
    });

    test("cta template has call-to-action elements", () => {
      const template = getTemplate("cta-001");
      expect(template).not.toBeNull();
      expect(template?.html).toContain("{{cta_headline}}");
      expect(template?.html).toContain("{{primary_button_text}}");
    });

    test("footer template has navigation sections", () => {
      const template = getTemplate("footer-001");
      expect(template).not.toBeNull();
      expect(template?.html).toContain("footer");
      expect(template?.html).toContain("{{company_name}}");
    });

    test("testimonials template has quote structure", () => {
      const template = getTemplate("testimonials-001");
      expect(template).not.toBeNull();
      expect(template?.html).toContain("blockquote");
      expect(template?.html).toContain("{{testimonial_1_text}}");
    });
  });

  describe("searchTemplates", () => {
    test("finds templates by category name", () => {
      const results = searchTemplates("hero");
      expect(results.length).toBeGreaterThanOrEqual(1);
      expect(results.some((r) => r.category === "hero")).toBe(true);
    });

    test("finds templates by tag", () => {
      const results = searchTemplates("social-proof");
      expect(results.length).toBeGreaterThanOrEqual(1);
      expect(results.some((r) => r.category === "testimonials")).toBe(true);
    });

    test("search is case-insensitive", () => {
      const results1 = searchTemplates("HERO");
      const results2 = searchTemplates("hero");
      expect(results1.length).toBe(results2.length);
    });

    test("returns empty array for no matches", () => {
      const results = searchTemplates("xyznonexistent");
      expect(results).toEqual([]);
    });

    test("returns all templates for empty query", () => {
      const results = searchTemplates("");
      const all = listTemplates();
      expect(results.length).toBe(all.length);
    });

    test("searches across description text", () => {
      const results = searchTemplates("landing");
      expect(results.length).toBeGreaterThanOrEqual(1);
    });

    test("search results do not include HTML", () => {
      const results = searchTemplates("hero");
      for (const r of results) {
        expect((r as unknown as Record<string, unknown>).html).toBeUndefined();
      }
    });
  });

  describe("getTemplateCount", () => {
    test("returns correct count", () => {
      const count = getTemplateCount();
      expect(count).toBeGreaterThanOrEqual(5);
      expect(count).toBe(listTemplates().length);
    });
  });
});
