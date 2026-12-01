import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { renderToString } from "react-dom/server";
import { renderSafeMarkdownNode } from "../assistant-markdown";

const SESSION_ID = "11111111-2222-3333-4444-555555555555";

function writtenFiles(...paths: string[]): ReadonlyMap<string, { seq: number; deletedAt: string | null }> {
  return new Map(paths.map((path) => [path, { seq: 1, deletedAt: null }]));
}

function render(
  markup: string,
  overrides: {
    files?: ReadonlyMap<string, { seq: number; deletedAt: string | null }>;
    sessionId?: string | null;
    messageSeq?: number | null;
  } = {},
): string {
  const { document, window } = parseHTML(`<!doctype html><html><body>${markup}</body></html>`);
  Object.assign(globalThis, { Node: window.Node, Element: window.Element });
  const node = document.body.firstChild;
  if (!node) throw new Error("missing markdown node");
  return renderToString(
    renderSafeMarkdownNode(node as unknown as ChildNode, "bare", {
      sessionId: overrides.sessionId === undefined ? SESSION_ID : overrides.sessionId,
      onFileClick: () => {},
      messageSeq: overrides.messageSeq === undefined ? 5 : overrides.messageSeq,
      files: overrides.files ?? writtenFiles("index.html"),
      firstFileWriteSeqs: new Map([["index.html", 1]]),
      sessionTerminal: true,
    }),
  );
}

describe("bare workspace file paths in assistant prose", () => {
  test("links a bare path the session actually wrote", () => {
    const html = render("<p>Файл: index.html</p>");

    expect(html).toContain(`/api/agent/sessions/${SESSION_ID}/files/index.html`);
    expect(html).toContain('aria-label="Open index.html in preview"');
    expect(html).toContain("index.html");
  });

  test("leaves the surrounding prose byte-exact around the link", () => {
    const html = render("<p>Файл: index.html — готово</p>");

    expect(html).toContain("Файл: ");
    expect(html).toContain(" — готово");
    expect(html.match(/<a/g)).toHaveLength(1);
  });

  test("does not link a path the session never wrote", () => {
    const html = render("<p>Edit package.json to continue.</p>");

    expect(html).not.toContain("<a");
    expect(html).toContain("package.json");
  });

  test("respects word boundaries and does not link a longer neighbouring name", () => {
    const html = render("<p>See my-index.html for the draft.</p>", { files: writtenFiles("index.html") });

    expect(html).not.toContain("<a");
  });

  test("does not link a written root file as the tail of a different folder's path", () => {
    expect(render("<p>Відкрий my site/index.html.</p>")).not.toContain("<a");
    expect(render("<p>Відкрий мій-сайт/index.html.</p>")).not.toContain("<a");
  });

  test("leaves a sentence-ending dot outside the link", () => {
    const html = render("<p>Файли: index.html.</p>");

    expect(html).toContain(">index.html</a>.");
  });

  test("does not link a file the session deleted", () => {
    const html = render("<p>Файл: index.html</p>", {
      files: new Map([["index.html", { seq: 1, deletedAt: "2026-10-06T00:00:00Z" }]]),
    });

    expect(html).not.toContain("<a");
  });

  test("links a nested written path written as prose", () => {
    const html = render("<p>Оновив src/app.tsx сьогодні.</p>", { files: writtenFiles("src/app.tsx") });

    expect(html).toContain(`/api/agent/sessions/${SESSION_ID}/files/src/app.tsx`);
  });

  test("stays inert when the message precedes the file write", () => {
    const html = render("<p>Файл: index.html</p>", { messageSeq: 0 });

    expect(html).not.toContain("<a");
    expect(html).toContain("index.html");
  });

  test("does not link inside inline code or an existing anchor twice", () => {
    const code = render("<p><code>index.html</code></p>");
    const anchor = render('<p><a href="https://example.com">index.html</a></p>');

    expect(code.match(/<a/g)).toHaveLength(1);
    expect(anchor.match(/<a/g)).toHaveLength(1);
    expect(anchor).toContain('href="https://example.com"');
  });

  test("links a path that shares its sentence with a doc citation", () => {
    const html = render("<p>See doc:publish-sites and index.html, then index.html again.</p>");

    expect(html).toContain('href="/docs/capabilities/publish-sites"');
    expect(html.match(/files\/index\.html/g)).toHaveLength(2);
    expect(html).toContain(", then ");
  });

  test("makes no link without a session or a file map", () => {
    expect(render("<p>Файл: index.html</p>", { sessionId: null })).not.toContain("<a");
    expect(render("<p>Файл: index.html</p>", { files: new Map() })).not.toContain("<a");
  });
});
