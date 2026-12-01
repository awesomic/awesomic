import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { TrendModelBadges } from "../trend-model-badges";

function render(models: string[] | undefined) {
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <TrendModelBadges models={models} />
    </MemoryRouter>,
  );
  return { html, document: parseHTML(`<!doctype html><html><body>${html}</body></html>`).document };
}

describe("TrendModelBadges", () => {
  test("links at most three models to the model-filtered Trends list", () => {
    const { document } = render(["claude-code", "codex", "cursor", "opencode"]);
    const links = Array.from(document.querySelectorAll("a"));

    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/explore?model=claude-code&type=made",
      "/explore?model=codex&type=made",
      "/explore?model=cursor&type=made",
    ]);
    expect(links.map((link) => link.querySelector(".sr-only")?.textContent)).toEqual([
      "Show trends made with Claude Code",
      "Show trends made with Codex",
      "Show trends made with Cursor",
    ]);
    expect(links.every((link) => link.querySelector("svg"))).toBe(true);
  });

  test("encodes catalog ids that carry a slash or brackets", () => {
    const { html } = render(["cursor/gpt-5.5", "claude-opus-4-8[1m]"]);
    expect(html).toContain('href="/explore?model=cursor%2Fgpt-5.5&amp;type=made"');
    expect(html).toContain('href="/explore?model=claude-opus-4-8%5B1m%5D&amp;type=made"');
  });

  test("shows an unknown id by its initial and name", () => {
    const { document } = render(["mystery-model"]);
    const link = document.querySelector("a");
    expect(link?.textContent).toContain("M");
    expect(link?.querySelector(".sr-only")?.textContent).toBe("Show trends made with mystery-model");
  });

  test("renders nothing without models", () => {
    expect(render([]).html).toBe("");
    expect(render(undefined).html).toBe("");
  });
});
