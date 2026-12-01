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
    renderSafeMarkdownNode(node as unknown as ChildNode, "link", {
      sessionId: null,
      onFileClick: undefined,
    }),
  );
}

describe("assistant external links", () => {
  test("prefixes an https link with the site favicon and keeps it opening in a new tab", () => {
    const html = render('<p>See <a href="https://stripe.com/pricing">Pricing &amp; Fees</a>.</p>');

    expect(html).toContain('href="https://stripe.com/pricing"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noreferrer noopener"');
    expect(html).toContain('src="https://www.google.com/s2/favicons?domain_url=https%3A%2F%2Fstripe.com&amp;sz=64"');
    expect(html).toMatch(/referrerpolicy="no-referrer"/i);
    expect(html).toContain("Pricing");
    expect(html).toContain("Fees");
  });

  test("leaves http and workspace links without a favicon", () => {
    const http = render('<p><a href="http://intranet.local/docs">docs</a></p>');
    const workspace = render('<p><a href="slides/slide-01/index.html">slide</a></p>');

    expect(http).toContain('href="http://intranet.local/docs"');
    expect(http).not.toContain("favicon.ico");
    expect(workspace).not.toContain("favicon.ico");
  });
});
