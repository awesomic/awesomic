import { describe, expect, test } from "bun:test";
import { renderMarkdown } from "../markdown";

const T = "22222222-2222-4222-8222-222222222222";

describe("renderMarkdown — browser tab links", () => {
  test("admits exactly browser-tab:<uuid> as an anchor", () => {
    expect(renderMarkdown(`See [GitHub](browser-tab:${T}).`)).toContain(`<a href="browser-tab:${T}">GitHub</a>`);
  });

  test("normalizes the id to lower case", () => {
    expect(renderMarkdown(`[x](browser-tab:${T.toUpperCase()})`)).toContain(`href="browser-tab:${T}"`);
  });

  test.each([
    "browser-tab:not-a-uuid",
    `browser-tab:${T}x`,
    `browser-tab:${T}?a=1`,
    `browser-tab://${T}`,
    `BROWSER-TAB:${T}`,
    "browser-tab:",
    `browser-tab:${T}"onclick="x`,
  ])("leaves %s as literal text", (href) => {
    const html = renderMarkdown(`[x](${href})`);
    expect(html).not.toContain("<a ");
  });

  test("other schemes stay literal as before", () => {
    expect(renderMarkdown("[x](javascript:alert(1))")).not.toContain("<a ");
  });
});
