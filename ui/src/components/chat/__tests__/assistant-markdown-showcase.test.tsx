import { describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { parseHTML } from "linkedom";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { renderSafeMarkdownNode } from "../assistant-markdown";

function render(markup: string, showcaseExamples = true): string {
  const { document, window } = parseHTML(`<!doctype html><html><body>${markup}</body></html>`);
  Object.assign(globalThis, { Node: window.Node, Element: window.Element });
  const node = document.body.firstChild;
  if (!node) throw new Error("missing markdown node");
  const content = renderSafeMarkdownNode(node as unknown as ChildNode, "showcase", {
    sessionId: null,
    onFileClick: undefined,
    ...(showcaseExamples ? { showcaseExamples } : {}),
  });
  return renderToString(
    createElement(QueryClientProvider, { client: new QueryClient() }, createElement(MemoryRouter, null, content)),
  );
}

describe("assistant showcase examples", () => {
  test("a paragraph of only showcase tokens becomes the example row, not text", () => {
    const html = render("<p>showcase:landing-page showcase:presentations showcase:videos</p>");

    expect(html).toContain("data-showcase-row");
    expect(html).not.toContain("showcase:landing-page");
  });

  test("tokens inside prose and unknown-only rows never render a row", () => {
    expect(render("<p>See showcase:videos for ideas.</p>")).not.toContain("data-showcase-row");
    expect(render("<p>showcase:podcasts</p>")).toBe("");
  });

  test("a person's message keeps showcase tokens as text", () => {
    const html = render("<p>showcase:apps</p>", false);

    expect(html).not.toContain("data-showcase-row");
    expect(html).toContain("showcase:apps");
  });
});
