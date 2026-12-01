import { describe, expect, test } from "bun:test";
import type { Location } from "react-router-dom";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";

installStoragePolyfills();
const { paneLocation } = await import("../pane-router");

const windowLocation = {
  pathname: "/tasks/a",
  search: "?view=files",
  hash: "#x",
  state: { from: 1 },
  key: "w",
} as Location;

describe("paneLocation", () => {
  test("the focused pane shows the window's own location, state and key included", () => {
    expect(paneLocation("/tasks/b", windowLocation, null, null)).toBe(windowLocation);
  });

  test("keeps the same location object while the tab's address is unchanged", () => {
    const first = paneLocation("/tasks/b?view=chat", null, null, null);
    expect(paneLocation("/tasks/b?view=chat", null, first, null)).toBe(first);
  });

  test("builds a fresh location, with the navigation's state, when the address changes", () => {
    const first = paneLocation("/tasks/b", null, null, null);
    const next = paneLocation("/tasks/c?view=files", null, first, { from: "pane" });
    expect(next).not.toBe(first);
    expect(next).toMatchObject({ pathname: "/tasks/c", search: "?view=files", hash: "", state: { from: "pane" } });
    expect(next.key).not.toBe(first.key);
  });

  test("gaining focus on the same address keeps the pane's own location, so its page does not re-render", () => {
    const own = paneLocation("/tasks/b?view=chat", null, null, null);
    const arrived = { pathname: "/tasks/b", search: "?view=chat", hash: "", state: null, key: "k2" } as Location;
    expect(paneLocation("/tasks/b?view=chat", arrived, own, null, true)).toBe(own);
  });

  test("a window navigation on a pane that already holds the window's address is a new location", () => {
    const current = { pathname: "/tasks/b", search: "", hash: "", state: null, key: "k1" } as Location;
    const again = { ...current, key: "k2" } as Location;
    expect(paneLocation("/tasks/b", again, current, null, false)).toBe(again);
  });

  test("gaining focus with navigation state hands the page the window's location", () => {
    const own = paneLocation("/tasks/b", null, null, null);
    const arrived = { pathname: "/tasks/b", search: "", hash: "", state: { fresh: true }, key: "k3" } as Location;
    expect(paneLocation("/tasks/b", arrived, own, null, true)).toBe(arrived);
  });
});
