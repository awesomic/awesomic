/**
 * A workspace file link in chat can be cmd/middle-clicked, opened in a new tab,
 * or copied. The page behind it may be a generated HTML file whose scripts read
 * `location.search`, so the href must never carry the viewer's session token.
 * The new tab authenticates with the httpOnly session cookie instead.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { renderToString } from "react-dom/server";
import { renderSafeMarkdownNode } from "../assistant-markdown";
import { resolveImageResultLink } from "../image-result-link";

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const SESSION_TOKEN = "session-token-that-must-not-leak";

const DOM_GLOBALS = ["localStorage", "Node", "Element"] as const;
const originalGlobals = new Map(DOM_GLOBALS.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));

beforeEach(() => {
  const store = new Map<string, string>([["somic_auth_token", SESSION_TOKEN]]);
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
      clear: () => store.clear(),
    },
  });
});

// Restore every global this file sets, so later files in the same bun run
// never see this file's linkedom `Node`/`Element` or its token store.
afterEach(() => {
  for (const [key, descriptor] of originalGlobals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

function renderLinks(markup: string): HTMLAnchorElement[] {
  const { document, window } = parseHTML(`<!doctype html><html><body>${markup}</body></html>`);
  Object.assign(globalThis, { Node: window.Node, Element: window.Element });
  const node = document.body.firstChild;
  if (!node) throw new Error("missing markdown node");
  const html = renderToString(
    renderSafeMarkdownNode(node as unknown as ChildNode, "file-link", {
      sessionId: SESSION_ID,
      onFileClick: () => {},
    }),
  );
  const rendered = parseHTML(`<!doctype html><html><body>${html}</body></html>`).document;
  return Array.from(rendered.querySelectorAll("a")) as unknown as HTMLAnchorElement[];
}

describe("chat workspace file links", () => {
  test("a markdown file link opens the session file without the session token", () => {
    const [link] = renderLinks('<p>Open <a href="reports/evil.html">the report</a>.</p>');
    const href = link?.getAttribute("href") ?? "";

    expect(link?.getAttribute("target")).toBe("_blank");
    expect(new URL(href).pathname).toBe(`/api/agent/sessions/${SESSION_ID}/files/reports/evil.html`);
    expect(new URL(href).searchParams.has("access_token")).toBe(false);
    expect(href).not.toContain(SESSION_TOKEN);
  });

  test("a markdown file link with a line position opens the file, not a path ending in the line number", () => {
    // The agent cites its absolute workspace path; a bare `index.html:164` never
    // becomes an anchor, because the Markdown renderer reads `index.html:` as a scheme.
    const href = "/vercel/sandbox/artifacts/projects/22222222-2222-4222-8222-222222222222/index.html:164";
    const [link] = renderLinks(`<p>Updated <a href="${href}">index.html</a>.</p>`);

    expect(new URL(link?.getAttribute("href") ?? "").pathname).toBe(
      `/api/agent/sessions/${SESSION_ID}/files/index.html`,
    );
  });

  test("an inline-code file link opens the session file without the session token", () => {
    const [link] = renderLinks("<p>See <code>site/index.html</code></p>");
    const href = link?.getAttribute("href") ?? "";

    expect(new URL(href).pathname).toBe(`/api/agent/sessions/${SESSION_ID}/files/site/index.html`);
    expect(new URL(href).searchParams.has("access_token")).toBe(false);
    expect(href).not.toContain(SESSION_TOKEN);
  });

  test("an image tool result link carries no session token", () => {
    const link = resolveImageResultLink(SESSION_ID, "images/hero.png");

    expect(link.kind).toBe("workspace");
    const url = link.kind === "workspace" ? link.url : "";
    expect(new URL(url).searchParams.has("access_token")).toBe(false);
    expect(url).not.toContain(SESSION_TOKEN);
  });
});
