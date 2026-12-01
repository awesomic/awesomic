import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { renderToString } from "react-dom/server";
import { renderSafeMarkdownNode } from "../assistant-markdown";

function render(markup: string): string {
  const { document, window } = parseHTML(`<!doctype html><html><body>${markup}</body></html>`);
  Object.assign(globalThis, {
    Node: window.Node,
    Element: window.Element,
  });
  const node = document.body.firstChild;
  if (!node) throw new Error("missing markdown node");
  return renderToString(
    renderSafeMarkdownNode(node as unknown as ChildNode, "citation", {
      sessionId: null,
      onFileClick: undefined,
    }),
  );
}

describe("assistant doc citations", () => {
  test("links known citations and leaves unknown citations as text", () => {
    const html = render("<p>Read doc:publish-sites, then doc:not-published.</p>");

    expect(html).toContain('href="/docs/capabilities/publish-sites"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noreferrer noopener"');
    expect(html).toContain("doc:not-published");
  });

  test("shows a known citation as its doc title, not the raw id", () => {
    const html = render("<p>Read doc:publish-sites.</p>");

    expect(html).toContain("Publish a Studio site");
    expect(html).not.toContain(">doc:publish-sites<");
  });

  test("a code span that is exactly one known citation is that citation; other code stays code", () => {
    // Agents copy the backticks from their instructions; Kjaer saw a raw `doc:what-is-studio` this way.
    const exact = render("<p><code>doc:what-is-studio</code></p>");
    const mixed = render("<p><code>see doc:publish-sites</code></p>");
    const unknown = render("<p><code>doc:not-published</code></p>");
    const anchor = render('<p><a href="https://example.com">doc:publish-sites</a></p>');

    expect(exact).toContain('href="/docs/capabilities/what-is-studio"');
    expect(exact).toContain("What is Awesomic?");
    expect(exact).not.toContain("<code>");
    expect(mixed).not.toContain("<a");
    expect(unknown).toContain("<code>doc:not-published</code>");
    expect(anchor.match(/<a/g)).toHaveLength(1);
    expect(anchor).toContain('href="https://example.com"');
  });
});
