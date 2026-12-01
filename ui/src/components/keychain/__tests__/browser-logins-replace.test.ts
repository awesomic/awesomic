import { describe, expect, test } from "bun:test";
import type { BrowserLogin } from "@/api/browser";
// Radix picks its layout-effect hook when first imported, so the shared DOM goes in before the
// section (and its dialogs) load; otherwise the sibling sheet suites in this process never render.
import "./keychain-test-dom";

const { replaceBrowserLogin } = await import("../BrowserLoginsSection");

const row = (id: string, scope: BrowserLogin["scope"]) => ({ id, site: "example.com", scope }) as BrowserLogin;

describe("replaceBrowserLogin", () => {
  test("a rescoped login replaces its old row under its new id", () => {
    const next = replaceBrowserLogin([row("old", "user"), row("other", "user")], "old", row("new", "project"));
    expect(next.map((login) => [login.id, login.scope])).toEqual([
      ["new", "project"],
      ["other", "user"],
    ]);
  });
});
