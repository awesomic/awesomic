import { describe, expect, test } from "bun:test";
import { browserTabPath } from "../../lib/browser-contract";
import { keepLoadedAppTabTitle, tabTargetForRoute } from "../use-tab-route-sync";

const P = "11111111-1111-4111-8111-111111111111";
const T = "22222222-2222-4222-8222-222222222222";

describe("browser routes", () => {
  test("the canonical address is a browser tab", () => {
    expect(tabTargetForRoute(browserTabPath(P, T), "")).toEqual({
      kind: "browser",
      path: browserTabPath(P, T),
      title: "New tab",
    });
  });

  test("anything else under /browser is not", () => {
    expect(tabTargetForRoute(browserTabPath(P, T), "?url=x").kind).not.toBe("browser");
    expect(tabTargetForRoute(`/projects/${P}/browser/new`, "").kind).not.toBe("browser");
    expect(tabTargetForRoute(`/projects/ABCDEF12-1111-4111-8111-111111111111/browser/${T}`, "").kind).not.toBe(
      "browser",
    );
  });

  test("route sync keeps the title the page gave its tab", () => {
    const target = tabTargetForRoute(browserTabPath(P, T), "");
    const active = { id: "browser-1", kind: "browser" as const, path: browserTabPath(P, T), title: "GitHub" };
    expect(keepLoadedAppTabTitle(target, active).title).toBe("GitHub");
    expect(keepLoadedAppTabTitle(target, { ...active, path: "/tasks/x" }).title).toBe("New tab");
  });
});
