import { beforeEach, describe, expect, test } from "bun:test";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const { useProjectViewStore } = await import("../project-view-store");

/**
 * Project-view-store — Sprint 3 §3. The toggle is the only user-facing
 * behaviour; persistence is delegated to zustand's `persist` middleware
 * which we trust by convention (covered in other stores' tests).
 */

beforeEach(() => {
  installStoragePolyfills();
  useProjectViewStore.setState({ viewMode: "canvas" });
});

describe("useProjectViewStore", () => {
  test("defaults to canvas view", () => {
    expect(useProjectViewStore.getState().viewMode).toBe("canvas");
  });

  test("setViewMode swaps the active mode", () => {
    useProjectViewStore.getState().setViewMode("list");
    expect(useProjectViewStore.getState().viewMode).toBe("list");
    useProjectViewStore.getState().setViewMode("canvas");
    expect(useProjectViewStore.getState().viewMode).toBe("canvas");
  });

  test("toggle alternates between canvas and list", () => {
    useProjectViewStore.getState().toggle();
    expect(useProjectViewStore.getState().viewMode).toBe("list");
    useProjectViewStore.getState().toggle();
    expect(useProjectViewStore.getState().viewMode).toBe("canvas");
  });
});
