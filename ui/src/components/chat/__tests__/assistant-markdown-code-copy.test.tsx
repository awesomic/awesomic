import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { renderToString } from "react-dom/server";
import { TooltipProvider } from "../../ui";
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
    <TooltipProvider>
      {renderSafeMarkdownNode(node as unknown as ChildNode, "code", {
        sessionId: null,
        onFileClick: undefined,
      })}
    </TooltipProvider>,
  );
}

describe("assistant code block copy", () => {
  test("renders an always-visible copy button next to the code", () => {
    const html = render("<pre><code>echo hi</code></pre>");

    expect(html).toContain('aria-label="Copy code"');
    expect(html).not.toContain("opacity-0");
    expect(html).not.toContain("group-hover");
  });
});
