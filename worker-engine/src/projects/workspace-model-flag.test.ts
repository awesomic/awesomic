import { describe, expect, test } from "bun:test";

import { parseWorkspaceModelEnabled } from "./workspace-model-flag.ts";

describe("workspace-model project flag", () => {
  test("defaults unrecognized persisted values to off", () => {
    expect(parseWorkspaceModelEnabled(false)).toBe(false);
    expect(parseWorkspaceModelEnabled(null)).toBe(false);
    expect(parseWorkspaceModelEnabled("true")).toBe(false);
    expect(parseWorkspaceModelEnabled(true)).toBe(true);
  });
});
