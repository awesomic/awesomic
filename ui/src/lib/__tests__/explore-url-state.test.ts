import { describe, expect, test } from "bun:test";
import {
  exploreAppDetailHref,
  exploreCategoryHref,
  legacyExploreRedirect,
  legacyNewTaskRedirect,
  readExploreType,
  writeExploreType,
} from "../explore-url-state";

describe("Explore URL state", () => {
  test("defaults unknown and missing types to Featured", () => {
    expect(readExploreType(new URLSearchParams())).toBe("featured");
    expect(readExploreType(new URLSearchParams("type=unknown"))).toBe("featured");
  });

  test("round-trips every catalog type while keeping unrelated filters", () => {
    for (const type of ["featured", "made", "agents", "skills", "apps"] as const) {
      const written = writeExploreType(new URLSearchParams("q=calendar"), type);
      expect(readExploreType(written)).toBe(type);
      expect(written.get("q")).toBe("calendar");
    }
  });

  test("legacy list redirects preserve filters and replace a stale type", () => {
    expect(legacyExploreRedirect("apps", "?q=calendar&type=skills")).toBe("/explore?q=calendar&type=apps");
  });

  test("the legacy new-task route preserves its prompt query and hash", () => {
    expect(legacyNewTaskRedirect("?prompt=launch", "#composer")).toBe("/explore?prompt=launch#composer");
  });
});

describe("exploreAppDetailHref", () => {
  test("carries only the project, task and source the details popup binds to", () => {
    const params = new URLSearchParams("type=apps&q=slack&project=p-1&task=t-1&from=project&category=Chat");
    expect(exploreAppDetailHref("slack", params)).toBe("/explore/apps/slack?project=p-1&task=t-1&from=project");
  });

  test("encodes the key and omits an empty query", () => {
    expect(exploreAppDetailHref("team/linear", new URLSearchParams("type=apps"))).toBe("/explore/apps/team%2Flinear");
  });

  test("a category link keeps the page context app details need", () => {
    const params = new URLSearchParams("type=skills&category=design&project=p1&task=t1&from=chat");
    expect(exploreCategoryHref(params, "apps")).toBe("/explore?type=apps&project=p1&task=t1&from=chat");
    expect(exploreCategoryHref(params, "skills")).toBe("/explore?type=skills&project=p1&task=t1&from=chat");
    expect(exploreCategoryHref(new URLSearchParams("type=apps&category=Social+media"), "skills")).toBe(
      "/explore?type=skills",
    );
    expect(exploreCategoryHref(params, "featured")).toBe("/explore?project=p1&task=t1&from=chat");
    expect(exploreCategoryHref(new URLSearchParams(), "featured")).toBe("/explore");
  });
});
