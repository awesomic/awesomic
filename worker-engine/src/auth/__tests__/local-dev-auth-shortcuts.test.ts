import { describe, expect, test } from "bun:test";
import { isLocalDevAuthShortcutsEnabled, LOCAL_DEV_AUTH_SHORTCUTS_ENV } from "../local-dev-auth-shortcuts.ts";

describe("isLocalDevAuthShortcutsEnabled", () => {
  test("is off when the explicit local flag is absent, whatever NODE_ENV says", () => {
    expect(isLocalDevAuthShortcutsEnabled({})).toBe(false);
    expect(isLocalDevAuthShortcutsEnabled({ NODE_ENV: "development" })).toBe(false);
    expect(isLocalDevAuthShortcutsEnabled({ NODE_ENV: "test" })).toBe(false);
  });

  test("accepts only the exact value true", () => {
    expect(isLocalDevAuthShortcutsEnabled({ [LOCAL_DEV_AUTH_SHORTCUTS_ENV]: "1" })).toBe(false);
    expect(isLocalDevAuthShortcutsEnabled({ [LOCAL_DEV_AUTH_SHORTCUTS_ENV]: "TRUE" })).toBe(false);
    expect(isLocalDevAuthShortcutsEnabled({ [LOCAL_DEV_AUTH_SHORTCUTS_ENV]: "true" })).toBe(true);
  });

  test("production refuses the shortcuts even with the flag set", () => {
    expect(isLocalDevAuthShortcutsEnabled({ [LOCAL_DEV_AUTH_SHORTCUTS_ENV]: "true", NODE_ENV: "production" })).toBe(
      false,
    );
  });
});
