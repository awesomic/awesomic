import { beforeEach, describe, expect, it } from "bun:test";
import { STORAGE_KEYS } from "@/lib/storage-keys";
import { installStoragePolyfills } from "@/test-utils/storage-polyfill";
import { HOME_TASK_SOURCE_SWITCH, readHomeTaskSource } from "../home-task-source";

beforeEach(() => {
  installStoragePolyfills();
  localStorage.removeItem(STORAGE_KEYS.homeTaskSource);
});

// Public-only: no Talent mode, so My tasks (board and sidebar) has no Agent / Human switch and shows
// agent tasks, even for a browser that remembered "human" from elsewhere.
describe("My tasks source (open-source edition)", () => {
  it("offers no Agent / Human switch", () => {
    expect(HOME_TASK_SOURCE_SWITCH).toBe(false);
  });

  it("always reads agent tasks", () => {
    expect(readHomeTaskSource()).toBe("agent");
    localStorage.setItem(STORAGE_KEYS.homeTaskSource, "human");
    expect(readHomeTaskSource()).toBe("agent");
  });
});
