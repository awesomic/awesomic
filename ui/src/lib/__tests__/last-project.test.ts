import { beforeEach, describe, expect, it } from "bun:test";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";
import { readLastProject, rememberLastProject } from "../last-project";
import { STORAGE_KEYS } from "../storage-keys";

function withLocalStorage<T>(fn: () => T): T {
  return fn();
}

beforeEach(() => {
  installStoragePolyfills();
  withLocalStorage(() => {
    localStorage.removeItem(STORAGE_KEYS.lastProjectId);
  });
});

describe("rememberLastProject / readLastProject", () => {
  it("round-trips an id", () => {
    withLocalStorage(() => {
      const projectId = "00000000-0000-4000-8000-000000000001";
      rememberLastProject(projectId);
      expect(readLastProject()).toBe(projectId);
    });
  });

  it("returns null when nothing has been written", () => {
    withLocalStorage(() => {
      expect(readLastProject()).toBeNull();
    });
  });

  it("clears the id when null is passed", () => {
    withLocalStorage(() => {
      rememberLastProject("x");
      rememberLastProject(null);
      expect(readLastProject()).toBeNull();
    });
  });
});
