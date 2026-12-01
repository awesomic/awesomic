import { describe, expect, test } from "bun:test";
import { shouldKeepEditingFocus } from "../sidebar-focus";

const el = (tagName: string, contenteditable?: string) =>
  ({
    tagName,
    getAttribute: (name: string) => (name === "contenteditable" ? (contenteditable ?? null) : null),
  }) as unknown as Element;

describe("shouldKeepEditingFocus", () => {
  test("keeps focus for an active text field so inline rename is not blurred away", () => {
    expect(shouldKeepEditingFocus(el("INPUT"))).toBe(true);
    expect(shouldKeepEditingFocus(el("TEXTAREA"))).toBe(true);
    expect(shouldKeepEditingFocus(el("DIV", "true"))).toBe(true);
    expect(shouldKeepEditingFocus(el("DIV", ""))).toBe(true);
  });

  test("hands focus to the destination otherwise", () => {
    expect(shouldKeepEditingFocus(null)).toBe(false);
    expect(shouldKeepEditingFocus(el("DIV"))).toBe(false);
    expect(shouldKeepEditingFocus(el("BUTTON"))).toBe(false);
    expect(shouldKeepEditingFocus(el("DIV", "false"))).toBe(false);
  });
});
