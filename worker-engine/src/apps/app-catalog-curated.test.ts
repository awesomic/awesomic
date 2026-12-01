import { describe, expect, test } from "bun:test";
import { CURATED_APPS, CURATED_TOOLKITS, findCuratedApp } from "./app-catalog-curated.ts";
import {
  APP_CATEGORIES,
  findComingSoonApp,
  LISTED_CATEGORIES,
  SEARCH_SYNONYMS,
  VERIFIED_APPS,
} from "./app-catalog-overlay.ts";
import { TOOLKIT_SLUG_PATTERN } from "./app-wire.ts";

describe("curated apps", () => {
  test("each slug is listed once and is a valid toolkit slug", () => {
    expect(new Set(CURATED_TOOLKITS).size).toBe(CURATED_APPS.length);
    for (const slug of CURATED_TOOLKITS) expect(slug).toMatch(TOOLKIT_SLUG_PATTERN);
  });

  test("each line is short, plain and has no trailing period", () => {
    for (const app of CURATED_APPS) {
      expect([app.toolkit, app.name.length > 0]).toEqual([app.toolkit, true]);
      expect([app.toolkit, app.line.length <= 70]).toEqual([app.toolkit, true]);
      expect([app.toolkit, app.line.endsWith(".")]).toEqual([app.toolkit, false]);
    }
  });

  test("each app has 3 to 5 use cases of at most 60 characters", () => {
    for (const app of CURATED_APPS) {
      expect([app.toolkit, app.useCases.length >= 3 && app.useCases.length <= 5]).toEqual([app.toolkit, true]);
      for (const useCase of app.useCases) expect([useCase, useCase.length <= 60]).toEqual([useCase, true]);
    }
  });

  test("categories come from our closed list", () => {
    for (const app of CURATED_APPS) {
      expect(app.categories.length).toBeGreaterThan(0);
      for (const category of app.categories) expect(APP_CATEGORIES).toContain(category as never);
    }
  });

  test("every Verified app is curated and shows the curated copy", () => {
    for (const app of VERIFIED_APPS) {
      const curated = findCuratedApp(app.toolkit);
      expect(curated).not.toBeNull();
      expect(app).toMatchObject({
        name: curated?.name,
        description: curated?.line,
        categories: curated?.categories,
        use_cases: curated?.useCases,
      });
    }
  });

  test("Explore's chips are only categories that hold a curated app", () => {
    expect(LISTED_CATEGORIES).toContain("Design");
    expect(LISTED_CATEGORIES).not.toContain("AI");
    expect(LISTED_CATEGORIES).not.toContain("More");
    for (const category of LISTED_CATEGORIES) {
      expect(CURATED_APPS.some((app) => app.categories.includes(category))).toBe(true);
    }
  });

  test("every search synonym points at a curated or coming-soon app", () => {
    for (const [word, toolkits] of Object.entries(SEARCH_SYNONYMS)) {
      for (const toolkit of toolkits) {
        const listed = findCuratedApp(toolkit) !== null || findComingSoonApp(toolkit) !== null;
        expect([word, toolkit, listed]).toEqual([word, toolkit, true]);
      }
    }
  });

  test("the long tail is not curated", () => {
    expect(findCuratedApp("hackernews")).toBeNull();
    expect(findCuratedApp("gmail")?.name).toBe("Gmail");
  });
});
