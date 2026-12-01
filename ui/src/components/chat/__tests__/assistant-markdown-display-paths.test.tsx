import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { renderToStaticMarkup } from "react-dom/server";
import { TooltipProvider } from "../../ui";
import { renderSafeMarkdownNode } from "../assistant-markdown";

const UUID = "3d72c41b-5c04-4b74-ae01-2f541cc4e24d";
const PROJECT = `/vercel/sandbox/artifacts/projects/${UUID}`;
const CONTEXT = `/vercel/sandbox/artifacts/.somic-chat-contexts/${UUID}/launch-chat`;

/** The reply's rendered text, without markup: what a person reads. */
function shownText(markup: string): string {
  const { document, window } = parseHTML(`<!doctype html><html><body>${markup}</body></html>`);
  Object.assign(globalThis, { Node: window.Node, Element: window.Element });
  const node = document.body.firstChild;
  if (!node) throw new Error("missing markdown node");
  const html = renderToStaticMarkup(
    <TooltipProvider>
      {renderSafeMarkdownNode(node as unknown as ChildNode, "reply", { sessionId: null, onFileClick: undefined })}
    </TooltipProvider>,
  );
  return parseHTML(`<!doctype html><html><body>${html}</body></html>`).document.body.textContent ?? "";
}

describe("assistant replies: machine paths in shown text", () => {
  test("code keeps every path whole and rewrites only the sandbox", () => {
    const users = "/Users/someone/Documents/projects/client-site/src/components/Header.tsx";
    const tmp = "/tmp/pytest-of-root/pytest-12/test_build0/output/report/summary.json";
    const text = shownText(`<pre><code>cp ${users} ${tmp} ${PROJECT}/src/a.ts ${CONTEXT}/notes.md</code></pre>`);
    expect(text).toContain(`cp ${users} ${tmp} ./src/a.ts chat context/notes.md`);
    expect(shownText(`<p>Run <code>cat ${tmp}</code></p>`)).toContain(`cat ${tmp}`);
  });

  test("prose still shortens a long scratch path", () => {
    expect(shownText("<p>See /tmp/pytest-of-root/pytest-12/test_build0/output/report/summary.json</p>")).toBe(
      "See /tmp/…/test_build0/output/report/summary.json",
    );
  });

  test("an image with no viewer shows its path readably", () => {
    const text = shownText(`<p><img src="${CONTEXT}/shots/hero.png" alt=""></p>`);
    expect(text).toContain("chat context/shots/hero.png");
    expect(text).not.toContain("/vercel/");
    expect(shownText(`<p><a href="https://example.com"><img src="${PROJECT}/a.png" alt=""></a></p>`)).toBe("./a.png");
  });
});
