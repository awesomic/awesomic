import { beforeEach, describe, expect, it } from "bun:test";
import { STORAGE_KEYS } from "@/lib/storage-keys";
import { installStoragePolyfills } from "@/test-utils/storage-polyfill";
import { readHomeTaskSource, rememberHomeTaskSource } from "../home-task-source";

beforeEach(() => {
  installStoragePolyfills();
  localStorage.removeItem(STORAGE_KEYS.homeTaskSource);
});

describe("readHomeTaskSource / rememberHomeTaskSource", () => {
  it("comes back to Agent once it was chosen", () => {
    rememberHomeTaskSource("agent");
    expect(readHomeTaskSource()).toBe("agent");
  });

});
