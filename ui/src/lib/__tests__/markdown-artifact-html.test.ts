import { describe, expect, it } from "bun:test";
import { MARKDOWN_TABLE_SCROLL_CLASS } from "../markdown";
import { buildMarkdownArtifactHtml } from "../markdown-artifact-html";

describe("buildMarkdownArtifactHtml", () => {
  it("styles the table scroll region inside the isolated preview page, so a wide table scrolls sideways there too", () => {
    const html = buildMarkdownArtifactHtml(
      "| № | Файл | Що показує | Тривалість |\n|---|---|---|---|\n| 1 | `01-anything-you-make` | різні типи задач | 21 с |",
    );
    expect(html).toContain(`<div class="${MARKDOWN_TABLE_SCROLL_CLASS}"`);
    expect(html).toContain(`.${MARKDOWN_TABLE_SCROLL_CLASS} { max-width: 100%; overflow-x: auto;`);
    expect(html).toContain("overflow-wrap: break-word; word-break: normal;");
    expect(html).toContain(`.${MARKDOWN_TABLE_SCROLL_CLASS} > table:has(tr > :nth-child(4)) { min-width: 44rem; }`);
  });
});
