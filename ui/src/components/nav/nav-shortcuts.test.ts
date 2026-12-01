import { describe, expect, test } from "bun:test";
import { navShortcutFor, navShortcutLabel } from "./nav-shortcuts";
import { visibleNavSections } from "./sections";

const key = (k: string, extra: Partial<Parameters<typeof navShortcutFor>[0]> = {}) => ({
  key: k,
  metaKey: true,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  ...extra,
});
const sections = visibleNavSections({ role: "user", chatV1: true });

describe("navShortcutFor", () => {
  test("Cmd or Ctrl + digit opens the section that owns the digit", () => {
    expect(navShortcutFor(key("1"), sections)).toEqual({ kind: "section", id: "messages" });
    expect(navShortcutFor(key("2", { metaKey: false, ctrlKey: true }), sections)).toEqual({
      kind: "section",
      id: "tasks",
    });
    expect(navShortcutFor(key("3"), sections)).toEqual({ kind: "section", id: "projects" });
    expect(navShortcutFor(key("4"), sections)).toEqual({ kind: "section", id: "explore" });
    expect(navShortcutFor(key("5"), sections)).toEqual({ kind: "section", id: "settings" });
  });
  test("a digit of a hidden section does nothing", () => {
    expect(navShortcutFor(key("6"), sections)).toBeNull();
    expect(navShortcutFor(key("1"), visibleNavSections({ role: "user", chatV1: false }))).toBeNull();
  });
  test("Cmd or Ctrl + backslash toggles the panel", () => {
    expect(navShortcutFor(key("\\"), sections)).toEqual({ kind: "toggle-panel" });
  });
  test("plain digits and other modifiers are left alone", () => {
    expect(navShortcutFor(key("1", { metaKey: false }), sections)).toBeNull();
    expect(navShortcutFor(key("1", { altKey: true }), sections)).toBeNull();
    expect(navShortcutFor(key("1", { shiftKey: true }), sections)).toBeNull();
  });
  test("a layout whose digit row types symbols still reaches the section by its physical key", () => {
    expect(navShortcutFor(key("&", { code: "Digit1" }), sections)).toEqual({ kind: "section", id: "messages" });
    expect(navShortcutFor(key("*", { code: "Backslash" }), sections)).toEqual({ kind: "toggle-panel" });
  });
  test("the label names Cmd on Apple platforms and Ctrl elsewhere", () => {
    expect(navShortcutLabel(2, "MacIntel")).toBe("⌘2");
    expect(navShortcutLabel(2, "Win32")).toBe("Ctrl+2");
  });
});
